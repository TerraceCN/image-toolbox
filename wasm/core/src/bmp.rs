//! BMP 编解码（WASM 内核）。
//! 读取：24/32 位（BI_RGB、BI_BITFIELDS 任意掩码）、16 位位域、8 位调色板；不压缩。
//! 写出：24 位 BI_RGB（不透明，透明区域由调用方先按底色压平）。

pub enum DecodeResult {
    Needed(usize),
    Decoded {
        w: u32,
        h: u32,
        dpi: f32,
        pixels: Vec<u8>,
    },
}

#[inline]
fn le_u16(b: &[u8], o: usize) -> u16 {
    u16::from_le_bytes([b[o], b[o + 1]])
}

#[inline]
fn le_u32(b: &[u8], o: usize) -> u32 {
    u32::from_le_bytes([b[o], b[o + 1], b[o + 2], b[o + 3]])
}

#[inline]
fn extract_channel(v: u32, mask: u32) -> u8 {
    if mask == 0 {
        return 0;
    }
    let shift = mask.trailing_zeros();
    let bits = mask.count_ones();
    let max = if bits >= 32 {
        u32::MAX as u64
    } else {
        ((1u64 << bits) - 1) as u64
    };
    let val = ((v & mask) >> shift) as u64;
    ((val * 255 + max / 2) / max) as u8
}

pub fn decode(src: &[u8], cap: usize) -> Result<DecodeResult, &'static str> {
    if src.len() < 54 || &src[..2] != b"BM" {
        return Err("不是有效的 BMP 文件");
    }
    let pixel_off = le_u32(src, 10) as usize;
    let dib = le_u32(src, 14) as usize;
    if dib < 40 {
        return Err("不支持的 BMP 头（仅支持 40 字节及以上的 BITMAPINFOHEADER）");
    }
    if dib > src.len() || 14usize.checked_add(dib).map_or(true, |e| e > src.len()) {
        return Err("BMP 头不完整");
    }
    let w_i = i32::from_le_bytes([src[18], src[19], src[20], src[21]]);
    let h_i = i32::from_le_bytes([src[22], src[23], src[24], src[25]]);
    let bpp = le_u16(src, 28);
    let compression = le_u32(src, 30);
    let ppm_x = i32::from_le_bytes([src[38], src[39], src[40], src[41]]);
    let colors_used = le_u32(src, 46) as usize;
    let top_down = h_i < 0;
    let w = w_i.unsigned_abs() as usize;
    let h = h_i.unsigned_abs() as usize;
    if w == 0 || h == 0 {
        return Err("BMP 尺寸无效");
    }
    if w > 32767 || h > 32767 || (w as u64) * (h as u64) > 64_000_000 {
        return Err("BMP 图像尺寸超出处理上限（单边不超过 32767，总像素不超过 6400 万）");
    }
    let mut rmask = 0u32;
    let mut gmask = 0u32;
    let mut bmask = 0u32;
    let mut amask = 0u32;
    let masks_ok = match (bpp, compression) {
        (24, 0) | (32, 0) | (8, 0) => true,
        (32, 3) | (16, 3) => {
            if 54 + 12 > src.len() {
                return Err("BMP 位域掩码缺失");
            }
            rmask = le_u32(src, 54);
            gmask = le_u32(src, 58);
            bmask = le_u32(src, 62);
            if dib >= 56 && 66 + 4 <= src.len() {
                amask = le_u32(src, 66);
            }
            if compression == 3 && bpp == 32 && amask == 0 && dib >= 56 {
                // V4/V5 中 alpha 掩码为 0 时视为不透明
            }
            true
        }
        _ => false,
    };
    if !masks_ok {
        return Err("不支持的 BMP 格式（仅支持 8/24/32 位非压缩及 16/32 位位域）");
    }
    let row_size = ((bpp as usize * w + 31) / 32) * 4;
    let data_len = row_size
        .checked_mul(h)
        .ok_or("BMP 尺寸溢出")?;
    if pixel_off > src.len() || pixel_off.checked_add(data_len).map_or(true, |e| e > src.len()) {
        return Err("BMP 像素数据不完整");
    }
    // 调色板
    let mut palette: Vec<[u8; 3]> = Vec::new();
    if bpp <= 8 {
        let count = if colors_used > 0 {
            colors_used
        } else {
            1usize << bpp
        };
        let poff = 14 + dib;
        if poff + count * 4 > src.len() {
            return Err("BMP 调色板不完整");
        }
        palette.reserve(count);
        for i in 0..count {
            palette.push([src[poff + i * 4 + 2], src[poff + i * 4 + 1], src[poff + i * 4]]);
        }
    }
    // 32 位 BI_RGB 且 alpha 全 0 时按不透明处理（常见写法）
    let mut alpha_used = bpp == 32 && compression == 3 && amask != 0;
    if bpp == 32 && compression == 0 {
        let mut any_alpha = false;
        for y in 0..h {
            let row_off = pixel_off + y * row_size;
            for x in 0..w {
                if src[row_off + x * 4 + 3] != 0 {
                    any_alpha = true;
                    break;
                }
            }
            if any_alpha {
                break;
            }
        }
        alpha_used = any_alpha;
    }
    let need = w * h * 4;
    if cap < need {
        return Ok(DecodeResult::Needed(need));
    }
    let mut pixels = vec![0u8; need];
    for y in 0..h {
        let src_row = if top_down { y } else { h - 1 - y };
        let row = &src[pixel_off + src_row * row_size..pixel_off + (src_row + 1) * row_size];
        let dst_row = &mut pixels[y * w * 4..(y + 1) * w * 4];
        match bpp {
            8 => {
                for x in 0..w {
                    let idx = row[x] as usize;
                    let c = if idx < palette.len() {
                        palette[idx]
                    } else {
                        [0, 0, 0]
                    };
                    let o = x * 4;
                    dst_row[o] = c[0];
                    dst_row[o + 1] = c[1];
                    dst_row[o + 2] = c[2];
                    dst_row[o + 3] = 255;
                }
            }
            24 => {
                for x in 0..w {
                    let o = x * 4;
                    dst_row[o] = row[x * 3 + 2];
                    dst_row[o + 1] = row[x * 3 + 1];
                    dst_row[o + 2] = row[x * 3];
                    dst_row[o + 3] = 255;
                }
            }
            32 if compression == 0 => {
                for x in 0..w {
                    let o = x * 4;
                    dst_row[o] = row[x * 4 + 2];
                    dst_row[o + 1] = row[x * 4 + 1];
                    dst_row[o + 2] = row[x * 4];
                    dst_row[o + 3] = if alpha_used { row[x * 4 + 3] } else { 255 };
                }
            }
            32 => {
                for x in 0..w {
                    let v = le_u32(row, x * 4);
                    let o = x * 4;
                    dst_row[o] = extract_channel(v, rmask);
                    dst_row[o + 1] = extract_channel(v, gmask);
                    dst_row[o + 2] = extract_channel(v, bmask);
                    dst_row[o + 3] = if amask != 0 {
                        extract_channel(v, amask)
                    } else {
                        255
                    };
                }
            }
            16 => {
                for x in 0..w {
                    let v = le_u16(row, x * 2) as u32;
                    let o = x * 4;
                    dst_row[o] = extract_channel(v, rmask);
                    dst_row[o + 1] = extract_channel(v, gmask);
                    dst_row[o + 2] = extract_channel(v, bmask);
                    dst_row[o + 3] = if amask != 0 {
                        extract_channel(v, amask)
                    } else {
                        255
                    };
                }
            }
            _ => return Err("不支持的 BMP 位深"),
        }
    }
    let dpi = if ppm_x > 0 {
        ppm_x as f32 * 0.0254
    } else {
        0.0
    };
    Ok(DecodeResult::Decoded {
        w: w as u32,
        h: h as u32,
        dpi,
        pixels,
    })
}

pub fn encode(src: &[u8], w: usize, h: usize, dpi: f32) -> Result<Vec<u8>, &'static str> {
    let row_size = (w * 3 + 3) / 4 * 4;
    let data_size = row_size * h;
    let total = 54 + data_size;
    let mut out = vec![0u8; total];
    out[0..2].copy_from_slice(b"BM");
    out[2..6].copy_from_slice(&(total as u32).to_le_bytes());
    out[10..14].copy_from_slice(&54u32.to_le_bytes());
    out[14..18].copy_from_slice(&40u32.to_le_bytes());
    out[18..22].copy_from_slice(&(w as i32).to_le_bytes());
    out[22..26].copy_from_slice(&(h as i32).to_le_bytes());
    out[26..28].copy_from_slice(&1u16.to_le_bytes());
    out[28..30].copy_from_slice(&24u16.to_le_bytes());
    out[30..34].copy_from_slice(&0u32.to_le_bytes());
    out[34..38].copy_from_slice(&(data_size as u32).to_le_bytes());
    let ppm = if dpi.is_finite() && dpi > 0.0 {
        (dpi as f64 / 0.0254).round().clamp(0.0, i32::MAX as f64) as i32
    } else {
        0
    };
    out[38..42].copy_from_slice(&ppm.to_le_bytes());
    out[42..46].copy_from_slice(&ppm.to_le_bytes());
    for y in 0..h {
        let sy = h - 1 - y;
        let dst_row = 54 + y * row_size;
        let src_row = sy * w * 4;
        for x in 0..w {
            let s = src_row + x * 4;
            let d = dst_row + x * 3;
            out[d] = src[s + 2];
            out[d + 1] = src[s + 1];
            out[d + 2] = src[s];
        }
    }
    Ok(out)
}
