//! PNG IDAT 重压（压缩等级 0..9）：在 WASM 内解压 → 按等级重新压缩 → 重建 PNG。
//! 仅重压 IDAT 数据流；其余块（IHDR/iCCP/eXIf/pHYs/…）的原始字节（含 CRC）原样保留。
//! 多 IDAT 输入按顺序合并后重写为单个 IDAT；0 长度 IDAT 合法。

use crate::mask::png_chunk;

const SIG: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
/// 解压后原始扫描线数据上限（字节）。64M 像素 RGBA ≈ 256MB + 行首字节，留余量。
const MAX_RAW: u64 = 512 * 1024 * 1024;

struct Chunk {
    typ: [u8; 4],
    start: usize,
    len: usize,
    end: usize,
}

fn channels(color_type: u8) -> Option<u64> {
    match color_type {
        0 => Some(1),
        2 => Some(3),
        3 => Some(1),
        4 => Some(2),
        6 => Some(4),
        _ => None,
    }
}

fn pass_dim(size: u32, start: usize, step: usize) -> u64 {
    let s = size as u64;
    let st = start as u64;
    if s <= st {
        0
    } else {
        (s - st + step as u64 - 1) / step as u64
    }
}

/// 依据 IHDR 精确计算解压后应得的字节数（含每行 / 每个 Adam7 pass 的 filter 字节）。
fn expected_raw_size(w: u32, h: u32, bit_depth: u8, color_type: u8, interlace: u8) -> Option<u64> {
    if bit_depth == 0 || bit_depth > 16 {
        return None;
    }
    let ch = channels(color_type)?;
    let bits = ch.checked_mul(bit_depth as u64)?;
    let row_bytes = |pw: u64| pw.checked_mul(bits).map(|v| (v + 7) / 8);
    match interlace {
        0 => {
            let stride = row_bytes(w as u64)?;
            stride.checked_add(1)?.checked_mul(h as u64)
        }
        1 => {
            // Adam7: (x_start, y_start, x_step, y_step)
            const PASSES: [(usize, usize, usize, usize); 7] = [
                (0, 0, 8, 8),
                (4, 0, 8, 8),
                (0, 4, 4, 8),
                (2, 0, 4, 4),
                (0, 2, 2, 4),
                (1, 0, 2, 2),
                (0, 1, 1, 2),
            ];
            let mut total = 0u64;
            for &(xs, ys, dx, dy) in PASSES.iter() {
                let pw = pass_dim(w, xs, dx);
                let ph = pass_dim(h, ys, dy);
                if pw == 0 || ph == 0 {
                    continue;
                }
                let stride = row_bytes(pw)?;
                total = total.checked_add(stride.checked_add(1)?.checked_mul(ph)?)?;
            }
            Some(total)
        }
        _ => None,
    }
}

pub fn recompress(src: &[u8], level: u8) -> Result<Vec<u8>, &'static str> {
    if src.len() < 8 || src[..8] != SIG {
        return Err("PNG 数据无效");
    }
    let mut chunks: Vec<Chunk> = Vec::new();
    let mut pos = 8usize;
    while pos + 12 <= src.len() {
        let len = u32::from_be_bytes([src[pos], src[pos + 1], src[pos + 2], src[pos + 3]]) as usize;
        let end = pos
            .checked_add(12)
            .and_then(|v| v.checked_add(len))
            .ok_or("PNG 数据损坏")?;
        if end > src.len() {
            return Err("PNG 数据不完整");
        }
        let mut typ = [0u8; 4];
        typ.copy_from_slice(&src[pos + 4..pos + 8]);
        chunks.push(Chunk {
            typ,
            start: pos,
            len,
            end,
        });
        pos = end;
        if &typ == b"IEND" {
            break;
        }
    }
    if chunks.is_empty() || &chunks[0].typ != b"IHDR" || chunks[0].len < 13 {
        return Err("PNG 结构无效");
    }
    if !chunks.iter().any(|c| &c.typ == b"IEND") {
        return Err("PNG 数据不完整（缺少 IEND）");
    }
    let ih = &src[chunks[0].start + 8..chunks[0].start + 8 + 13];
    let w = u32::from_be_bytes([ih[0], ih[1], ih[2], ih[3]]);
    let h = u32::from_be_bytes([ih[4], ih[5], ih[6], ih[7]]);
    let bit_depth = ih[8];
    let color_type = ih[9];
    let interlace = ih[12];
    if w == 0 || h == 0 {
        return Err("PNG 尺寸无效");
    }
    let expected = expected_raw_size(w, h, bit_depth, color_type, interlace)
        .ok_or("不支持的 PNG 格式（IHDR 参数无效）")?;
    if expected > MAX_RAW {
        return Err("PNG 图像数据超出处理上限");
    }

    // 合并 IDAT（可多块，按顺序拼接；0 长度块忽略）
    let mut idat_total: usize = 0;
    let mut idat_count = 0usize;
    for c in &chunks {
        if &c.typ == b"IDAT" {
            idat_total = idat_total.checked_add(c.len).ok_or("PNG 数据过大")?;
            idat_count += 1;
        }
    }
    if idat_count == 0 {
        return Err("PNG 缺少 IDAT 数据");
    }
    let mut merged = Vec::with_capacity(idat_total);
    for c in &chunks {
        if &c.typ == b"IDAT" {
            merged.extend_from_slice(&src[c.start + 8..c.start + 8 + c.len]);
        }
    }
    let raw = miniz_oxide::inflate::decompress_to_vec_zlib_with_limit(&merged, expected as usize)
        .map_err(|_| "PNG 解压失败")?;
    drop(merged);
    if raw.len() as u64 != expected {
        return Err("PNG 解压长度与 IHDR 不符");
    }
    let compressed = miniz_oxide::deflate::compress_to_vec_zlib(&raw, level.min(9));
    drop(raw);

    let mut out = Vec::with_capacity(src.len().saturating_sub(idat_total) + compressed.len() + 32);
    out.extend_from_slice(&SIG);
    let mut wrote_idat = false;
    for c in &chunks {
        if &c.typ == b"IDAT" {
            if !wrote_idat {
                png_chunk(&mut out, b"IDAT", &compressed);
                wrote_idat = true;
            }
            continue;
        }
        out.extend_from_slice(&src[c.start..c.end]);
    }
    drop(compressed);
    Ok(out)
}
