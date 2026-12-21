//! 文字排版（ab_glyph 轮廓栅格化，支持中文/多行/加粗/斜体）与水印合成（单点/平铺/错位平铺）。

use ab_glyph::{point, Font, FontRef, GlyphId, PxScale, ScaleFont};
use crate::pixels;

const MAX_SPRITE_SIDE: usize = 16384;
const MAX_SPRITE_PIXELS: usize = 32_000_000;
const MAX_TILES: usize = 100_000;

fn validate_text_args(text_bytes: &[u8], size: f32) -> Result<&str, &'static str> {
    if !(size.is_finite() && size > 0.0 && size <= 4096.0) {
        return Err("字号无效（需在 0..4096 像素之间）");
    }
    let text = std::str::from_utf8(text_bytes).map_err(|_| "文本不是有效的 UTF-8")?;
    if text.trim().is_empty() {
        return Err("文本内容为空");
    }
    Ok(text)
}

/// 栅格化文字为 alpha 掩码（不含颜色）。字体由调用方传入（可为已缓存的已解析字体）。
pub fn render_alpha<F: Font>(
    font: &F,
    text_bytes: &[u8],
    size: f32,
    bold: bool,
    italic: bool,
) -> Result<(usize, usize, Vec<u8>), &'static str> {
    let text = validate_text_args(text_bytes, size)?;
    // size 为 CSS 像素字号（em 大小）：ab_glyph 的 PxScale 表示 ascent-descent 的总高，
    // 这里按 font 的 em 比例换算，使 32px 字号的汉字视觉高度接近 32px。
    let upem = font.units_per_em().unwrap_or(1000.0).max(1.0);
    let px_scale = size * font.height_unscaled() / upem;
    let scale = PxScale::from(px_scale.max(1.0));
    let scaled = font.as_scaled(scale);
    let ascent = scaled.ascent();
    let descent = scaled.descent();
    let line_gap = scaled.line_gap();
    let line_h = (ascent - descent + line_gap).max(size * 1.05);
    let lines: Vec<&str> = text
        .split('\n')
        .map(|l| l.strip_suffix('\r').unwrap_or(l))
        .collect();
    let n_lines = lines.len();
    let block_h = (n_lines - 1) as f32 * line_h + (ascent - descent);

    const SHEAR: f32 = 0.21;
    let bold_px: i32 = if bold {
        ((size * 0.035).round() as i32).max(1)
    } else {
        0
    };

    struct Placed {
        gid: GlyphId,
        pen_x: f32,
        baseline_y: f32,
    }
    let mut placed: Vec<Placed> = Vec::new();
    let mut min_x = f32::INFINITY;
    let mut min_y = f32::INFINITY;
    let mut max_x = f32::NEG_INFINITY;
    let mut max_y = f32::NEG_INFINITY;

    for (li, line) in lines.iter().enumerate() {
        let baseline_y = -(block_h * 0.5) + ascent + li as f32 * line_h;
        let mut line_glyphs: Vec<(GlyphId, f32)> = Vec::new();
        let mut pen = 0f32;
        let mut prev: Option<GlyphId> = None;
        for ch in line.chars() {
            let gid = scaled.glyph_id(ch);
            if let Some(p) = prev {
                pen += scaled.kern(p, gid);
            }
            line_glyphs.push((gid, pen));
            pen += scaled.h_advance(gid);
            prev = Some(gid);
        }
        let offset_x = -pen * 0.5;
        for (gid, gx) in line_glyphs {
            let pen_x = gx + offset_x;
            placed.push(Placed {
                gid,
                pen_x,
                baseline_y,
            });
            let glyph = gid.with_scale_and_position(scale, point(pen_x, baseline_y));
            if let Some(outlined) = scaled.outline_glyph(glyph) {
                let b = outlined.px_bounds();
                let (mut x0, mut x1) = (b.min.x, b.max.x);
                let (y0, mut y1) = (b.min.y, b.max.y);
                if italic {
                    let shift_top = SHEAR * (baseline_y - y0);
                    let shift_bottom = SHEAR * (baseline_y - y1);
                    x0 += shift_top.min(shift_bottom);
                    x1 += shift_top.max(shift_bottom);
                }
                if bold_px > 0 {
                    x1 += bold_px as f32;
                    y1 += bold_px as f32;
                }
                min_x = min_x.min(x0);
                min_y = min_y.min(y0);
                max_x = max_x.max(x1);
                max_y = max_y.max(y1);
            }
        }
    }
    if !min_x.is_finite() {
        return Err("文本中没有可渲染的字形（字体缺少对应字符）");
    }
    let pad: i32 = 1 + bold_px;
    let bx0 = min_x.floor() as i32;
    let by0 = min_y.floor() as i32;
    let bx1 = max_x.ceil() as i32;
    let by1 = max_y.ceil() as i32;
    let sw = (bx1 - bx0 + 2 * pad).max(1) as usize;
    let sh = (by1 - by0 + 2 * pad).max(1) as usize;
    if sw > MAX_SPRITE_SIDE || sh > MAX_SPRITE_SIDE || sw * sh > MAX_SPRITE_PIXELS {
        return Err("文本渲染尺寸超出处理上限");
    }
    let mut alpha = vec![0u8; sw * sh];
    let offsets: [(i32, i32); 4] = [(0, 0), (bold_px, 0), (0, bold_px), (bold_px, bold_px)];
    let n_offsets = if bold_px > 0 { 4 } else { 1 };
    for g in &placed {
        let glyph = g
            .gid
            .with_scale_and_position(scale, point(g.pen_x, g.baseline_y));
        let outlined = match scaled.outline_glyph(glyph) {
            Some(o) => o,
            None => continue,
        };
        let b = outlined.px_bounds();
        let base_x = b.min.x as i32;
        let base_y = b.min.y as i32;
        outlined.draw(|px, py, cov| {
            if cov <= 0.0 {
                return;
            }
            let ax = base_x + px as i32;
            let ay = base_y + py as i32;
            let shift = if italic {
                (SHEAR * (g.baseline_y - (ay as f32 + 0.5))).round() as i32
            } else {
                0
            };
            let v = (cov * 255.0).round().clamp(0.0, 255.0) as u8;
            for k in 0..n_offsets {
                let dx = ax + shift + offsets[k].0 - bx0 + pad;
                let dy = ay + offsets[k].1 - by0 + pad;
                if dx >= 0 && dy >= 0 && (dx as usize) < sw && (dy as usize) < sh {
                    let idx = dy as usize * sw + dx as usize;
                    if v > alpha[idx] {
                        alpha[idx] = v;
                    }
                }
            }
        });
    }
    Ok((sw, sh, alpha))
}

/// 将 alpha 掩码着色为 straight RGBA。
pub fn colorize(alpha: &[u8], rgba: [u8; 4]) -> Vec<u8> {
    let mut out = vec![0u8; alpha.len() * 4];
    let ca = rgba[3] as u32;
    for (i, &a) in alpha.iter().enumerate() {
        let o = i * 4;
        out[o] = rgba[0];
        out[o + 1] = rgba[1];
        out[o + 2] = rgba[2];
        out[o + 3] = ((a as u32 * ca + 127) / 255) as u8;
    }
    out
}

pub fn render_text(
    font_bytes: &[u8],
    text_bytes: &[u8],
    size: f32,
    bold: bool,
    italic: bool,
    rgba: [u8; 4],
) -> Result<(usize, usize, Vec<u8>), &'static str> {
    validate_text_args(text_bytes, size)?;
    let font = FontRef::try_from_slice_and_index(font_bytes, 0)
        .map_err(|_| "字体数据无效或无法解析（需 TTF/OTF/TTC）")?;
    let (sw, sh, alpha) = render_alpha(&font, text_bytes, size, bold, italic)?;
    Ok((sw, sh, colorize(&alpha, rgba)))
}

fn transformed_size(sw: usize, sh: usize, angle: f32, scale: f32) -> (usize, usize) {
    let fw = sw as f32 * scale;
    let fh = sh as f32 * scale;
    match pixels::quarter_of(angle) {
        Some(q) => {
            if q % 2 == 1 {
                (
                    (fh.round().max(1.0)) as usize,
                    (fw.round().max(1.0)) as usize,
                )
            } else {
                (
                    (fw.round().max(1.0)) as usize,
                    (fh.round().max(1.0)) as usize,
                )
            }
        }
        None => {
            let rad = angle.to_radians();
            let c = rad.cos().abs();
            let s = rad.sin().abs();
            (
                ((fw * c + fh * s - 1e-4).ceil().max(1.0)) as usize,
                ((fw * s + fh * c - 1e-4).ceil().max(1.0)) as usize,
            )
        }
    }
}

/// 每行非零 alpha 的最小/最大列（左闭右开），用于跳过透明区。
fn row_spans(buf: &[u8], w: usize, h: usize) -> Vec<(usize, usize)> {
    let mut rows = vec![(0usize, 0usize); h];
    for y in 0..h {
        let row = &buf[y * w * 4..(y + 1) * w * 4];
        let mut x0: Option<usize> = None;
        let mut x1 = 0usize;
        for x in 0..w {
            if row[x * 4 + 3] != 0 {
                if x0.is_none() {
                    x0 = Some(x);
                }
                x1 = x + 1;
            }
        }
        if let Some(a) = x0 {
            rows[y] = (a, x1);
        }
    }
    rows
}

/// 双线性旋转/缩放精灵：与逐像素 `sample_bilinear_premul` 语义/运算顺序逐位一致，
/// 内部区域走展开的无边界检查快路径；边界像素回退逐像素路径（透明外语义不变）。
fn transform_bilinear(src: &[u8], sw: usize, sh: usize, dst: &mut [u8], w: usize, h: usize, angle: f32, scale: f32) {
    let rad = angle.to_radians();
    let (s, c) = (rad.sin(), rad.cos());
    let cw = w as f32 * 0.5;
    let ch = h as f32 * 0.5;
    let hsw = sw as f32 * 0.5;
    let hsh = sh as f32 * 0.5;
    let inv_scale = 1.0 / scale;
    let swi = sw as i32;
    let shi = sh as i32;
    let row_step = sw * 4;
    let base = src.as_ptr();
    for y in 0..h {
        let oy = y as f32 + 0.5 - ch;
        let row = y * w * 4;
        for x in 0..w {
            let ox = x as f32 + 0.5 - cw;
            let u = hsw + (ox * c + oy * s) * inv_scale;
            let v = hsh + (-ox * s + oy * c) * inv_scale;
            let di = row + x * 4;
            let fx = u - 0.5;
            let fy = v - 0.5;
            let x0 = fx.floor();
            let y0 = fy.floor();
            let x0i = x0 as i32;
            let y0i = y0 as i32;
            if x0i + 1 < 0 || y0i + 1 < 0 || x0i >= swi || y0i >= shi {
                // 四个采样点全部在精灵外：透明（dst 由调用方零初始化），跳过计算
                continue;
            }
            if x0i >= 0 && y0i >= 0 && x0i + 1 < swi && y0i + 1 < shi {
                let tx = fx - x0;
                let ty = fy - y0;
                let wx0 = 1.0 - tx;
                let wx1 = tx;
                let wy0 = 1.0 - ty;
                let wy1 = ty;
                let w00 = wx0 * wy0;
                let w10 = wx1 * wy0;
                let w01 = wx0 * wy1;
                let w11 = wx1 * wy1;
                let i00 = (y0i as usize) * row_step + (x0i as usize) * 4;
                unsafe {
                    let s00 = base.add(i00);
                    let s10 = s00.add(4);
                    let s01 = s00.add(row_step);
                    let s11 = s01.add(4);
                    // 与旧实现相同的运算顺序与 tap 顺序：(y0,x0),(y0,x1),(y1,x0),(y1,x1)
                    let f00 = pixels::F255[*s00.add(3) as usize] * w00;
                    let f10 = pixels::F255[*s10.add(3) as usize] * w10;
                    let f01 = pixels::F255[*s01.add(3) as usize] * w01;
                    let f11 = pixels::F255[*s11.add(3) as usize] * w11;
                    let mut r = *s00 as f32 * f00;
                    r += *s10 as f32 * f10;
                    r += *s01 as f32 * f01;
                    r += *s11 as f32 * f11;
                    let mut g = *s00.add(1) as f32 * f00;
                    g += *s10.add(1) as f32 * f10;
                    g += *s01.add(1) as f32 * f01;
                    g += *s11.add(1) as f32 * f11;
                    let mut b = *s00.add(2) as f32 * f00;
                    b += *s10.add(2) as f32 * f10;
                    b += *s01.add(2) as f32 * f01;
                    b += *s11.add(2) as f32 * f11;
                    let mut a = *s00.add(3) as f32 * w00;
                    a += *s10.add(3) as f32 * w10;
                    a += *s01.add(3) as f32 * w01;
                    a += *s11.add(3) as f32 * w11;
                    if a <= 0.0 {
                        dst[di] = 0;
                        dst[di + 1] = 0;
                        dst[di + 2] = 0;
                        dst[di + 3] = 0;
                    } else {
                        let inv = 255.0 / a;
                        dst[di] = (r * inv).round().clamp(0.0, 255.0) as u8;
                        dst[di + 1] = (g * inv).round().clamp(0.0, 255.0) as u8;
                        dst[di + 2] = (b * inv).round().clamp(0.0, 255.0) as u8;
                        dst[di + 3] = a.round().clamp(0.0, 255.0) as u8;
                    }
                }
                continue;
            }
            pixels::sample_bilinear_premul(src, sw, sh, u, v, &mut dst[di..di + 4]);
        }
    }
}

pub fn watermark_apply_impl(
    dst: &mut [u8],
    dw: usize,
    dh: usize,
    sprite: &[u8],
    sw: usize,
    sh: usize,
    mode: u32,
    x: f32,
    y: f32,
    gap_x: f32,
    gap_y: f32,
    angle: f32,
    scale: f32,
    opacity: f32,
    fullscreen_text: u32,
) -> Result<(), &'static str> {
    for v in [x, y, gap_x, gap_y, angle, scale, opacity] {
        if !v.is_finite() {
            return Err("水印参数无效");
        }
    }
    if mode > 2 {
        return Err("不支持的水印排版模式");
    }
    if !(scale > 0.0 && scale <= 100.0) {
        return Err("水印缩放倍数无效（0..100）");
    }
    if !(0.0..=1.0).contains(&opacity) {
        return Err("水印不透明度必须在 0..1 之间");
    }

    let identity = pixels::quarter_of(angle) == Some(0) && (scale - 1.0).abs() < 1e-6;
    let tw: usize;
    let th: usize;
    let transformed_storage: Vec<u8>;
    let tbuf: &[u8];
    if identity {
        tw = sw;
        th = sh;
        tbuf = sprite;
    } else if pixels::quarter_of(angle).is_some() && (scale - 1.0).abs() < 1e-6 {
        let q = pixels::quarter_of(angle).unwrap();
        tw = if q % 2 == 1 { sh } else { sw };
        th = if q % 2 == 1 { sw } else { sh };
        let mut buf = vec![0u8; tw * th * 4];
        for y in 0..th {
            for x in 0..tw {
                let mut cx = x as i32;
                let mut cy = y as i32;
                let mut cw = tw as i32;
                let mut ch = th as i32;
                for _ in 0..q {
                    let nx = cy;
                    let ny = cw - 1 - cx;
                    cx = nx;
                    cy = ny;
                    std::mem::swap(&mut cw, &mut ch);
                }
                if cx >= 0 && cy >= 0 && cx < sw as i32 && cy < sh as i32 {
                    let si = (cy as usize * sw + cx as usize) * 4;
                    let di = (y * tw + x) * 4;
                    buf[di..di + 4].copy_from_slice(&sprite[si..si + 4]);
                }
            }
        }
        transformed_storage = buf;
        tbuf = &transformed_storage;
    } else {
        let (w, h) = transformed_size(sw, sh, angle, scale);
        if w > MAX_SPRITE_SIDE || h > MAX_SPRITE_SIDE || w * h > MAX_SPRITE_PIXELS {
            return Err("水印变换后尺寸超出处理上限");
        }
        let mut buf = vec![0u8; w * h * 4];
        transform_bilinear(sprite, sw, sh, &mut buf, w, h, angle, scale);
        tw = w;
        th = h;
        transformed_storage = buf;
        tbuf = &transformed_storage;
    }

    let rows = row_spans(tbuf, tw, th);
    let stamp = |cx: f32, cy: f32, dst: &mut [u8]| {
        let dx = (cx - tw as f32 * 0.5).round() as i32;
        let dy = (cy - th as f32 * 0.5).round() as i32;
        pixels::composite_rows_impl(dst, dw, dh, tbuf, tw, th, dx, dy, opacity, &rows);
    };

    // 满屏文字水印（tile / stagger）：以画布中心为基准的旋转网格。
    // - 排版框取未旋转的文字精灵尺寸 (sw, sh)，忽略单个水印位置 x/y 与起始偏移；
    // - 横间距 = 相邻排版框沿文字方向的净空 gap_x；纵间距 = 垂直文字行方向的净空 gap_y；
    // - 网格随文字整体旋转 angle，倾斜不改变间距大小；
    // - 将画布四角逆变换到文字网格坐标系求范围，补足与画布边缘相交的水印并裁切。
    if fullscreen_text != 0 && mode != 0 {
        let step_u = sw as f32 + gap_x;
        let step_v = sh as f32 + gap_y;
        if step_u <= 0.0 || step_v <= 0.0 {
            return Err("水印间距过小（排版框尺寸 + 间距必须大于 0）");
        }
        let rad = angle.to_radians();
        let (s, c) = (rad.sin(), rad.cos());
        let ccx = dw as f32 * 0.5;
        let ccy = dh as f32 * 0.5;
        let mut umin = f32::INFINITY;
        let mut umax = f32::NEG_INFINITY;
        let mut vmin = f32::INFINITY;
        let mut vmax = f32::NEG_INFINITY;
        for &(px, py) in [(-ccx, -ccy), (ccx, -ccy), (-ccx, ccy), (ccx, ccy)].iter() {
            let u = px * c + py * s;
            let v = -px * s + py * c;
            umin = umin.min(u);
            umax = umax.max(u);
            vmin = vmin.min(v);
            vmax = vmax.max(v);
        }
        let bw = sw as f32 * 0.5;
        let bh = sh as f32 * 0.5;
        let hx = bw * c.abs() + bh * s.abs();
        let hy = bw * s.abs() + bh * c.abs();
        let j0 = ((vmin - bh) / step_v).ceil();
        let j1 = ((vmax + bh) / step_v).floor();
        if !j0.is_finite() || !j1.is_finite() || (j1 - j0) > MAX_TILES as f32 {
            return Err("水印平铺数量超出上限");
        }
        let mut count = 0usize;
        let mut j = j0 as i64;
        let j_end = j1 as i64;
        while j <= j_end {
            let row_off = if mode == 2 && j.rem_euclid(2) == 1 {
                step_u * 0.5
            } else {
                0.0
            };
            let v = j as f32 * step_v;
            let i0 = ((umin - bw - row_off) / step_u).ceil();
            let i1 = ((umax + bw - row_off) / step_u).floor();
            if i0.is_finite() && i1.is_finite() && (i1 - i0) <= MAX_TILES as f32 {
                let mut i = i0 as i64;
                let i_end = i1 as i64;
                while i <= i_end {
                    let u = i as f32 * step_u + row_off;
                    let wx = ccx + u * c - v * s;
                    let wy = ccy + u * s + v * c;
                    if wx + hx > 0.0 && wy + hy > 0.0 && wx - hx < dw as f32 && wy - hy < dh as f32 {
                        count += 1;
                        if count > MAX_TILES {
                            return Err("水印平铺数量超出上限");
                        }
                        stamp(wx, wy, dst);
                    }
                    i += 1;
                }
            }
            j += 1;
        }
        return Ok(());
    }

    match mode {
        0 => stamp(x, y, dst),
        _ => {
            let step_x = tw as f32 + gap_x;
            let step_y = th as f32 + gap_y;
            if step_x <= 0.0 || step_y <= 0.0 {
                return Err("水印间距过小（水印块尺寸 + 间距必须大于 0）");
            }
            let mut count = 0usize;
            let mut j: i64 = 0;
            loop {
                let cy = y + j as f32 * step_y;
                if cy - th as f32 * 0.5 >= dh as f32 {
                    break;
                }
                let row_off = if mode == 2 && j.rem_euclid(2) == 1 {
                    step_x * 0.5
                } else {
                    0.0
                };
                let mut i: i64 =
                    ((-(tw as f32) * 0.5 - (x + row_off)) / step_x).ceil().max(0.0) as i64;
                loop {
                    let cx = x + row_off + i as f32 * step_x;
                    if cx - tw as f32 * 0.5 >= dw as f32 {
                        break;
                    }
                    if cx + tw as f32 * 0.5 > 0.0 && cy + th as f32 * 0.5 > 0.0 {
                        count += 1;
                        if count > MAX_TILES {
                            return Err("水印平铺数量超出上限");
                        }
                        stamp(cx, cy, dst);
                    }
                    i += 1;
                }
                j += 1;
                if j > MAX_TILES as i64 {
                    return Err("水印平铺数量超出上限");
                }
            }
        }
    }
    Ok(())
}
