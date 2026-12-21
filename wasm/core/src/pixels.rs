//! 像素几何、重采样与合成（straight-alpha RGBA8，左上原点，x 向右 y 向下）。

pub const MAX_PIXELS: u64 = 64_000_000;

#[inline]
pub fn unpack_rgba(c: u32) -> [u8; 4] {
    [
        (c >> 24) as u8,
        (c >> 16) as u8,
        (c >> 8) as u8,
        c as u8,
    ]
}

pub fn check_dims(w: u32, h: u32) -> Result<(usize, usize), &'static str> {
    if w == 0 || h == 0 {
        return Err("图像尺寸必须大于 0");
    }
    if w > 32767 || h > 32767 || (w as u64) * (h as u64) > MAX_PIXELS {
        return Err("图像尺寸超出处理上限（单边不超过 32767，总像素不超过 6400 万）");
    }
    Ok((w as usize, h as usize))
}

/// 直通 alpha 的 source-over 混合：dst = src over dst。
#[inline]
pub fn blend_over(dst: &mut [u8], src: &[u8], opacity: f32) {
    let sa = (src[3] as f32 / 255.0) * opacity;
    if sa <= 0.0 {
        return;
    }
    let da = dst[3] as f32 / 255.0;
    let out_a = sa + da * (1.0 - sa);
    if out_a <= 0.0 {
        dst[0] = 0;
        dst[1] = 0;
        dst[2] = 0;
        dst[3] = 0;
        return;
    }
    let inv = 1.0 / out_a;
    for i in 0..3 {
        let v = (src[i] as f32 * sa + dst[i] as f32 * da * (1.0 - sa)) * inv;
        dst[i] = v.round().clamp(0.0, 255.0) as u8;
    }
    dst[3] = (out_a * 255.0).round().clamp(0.0, 255.0) as u8;
}

pub fn premul_from_rgba(src: &[u8]) -> Vec<f32> {
    let mut out = vec![0f32; src.len()];
    for i in (0..src.len()).step_by(4) {
        let a = src[i + 3] as f32;
        let f = a / 255.0;
        out[i] = src[i] as f32 * f;
        out[i + 1] = src[i + 1] as f32 * f;
        out[i + 2] = src[i + 2] as f32 * f;
        out[i + 3] = a;
    }
    out
}

pub fn unpremul_to_rgba(buf: &[f32], dst: &mut [u8]) {
    for i in (0..buf.len()).step_by(4) {
        let a = buf[i + 3];
        if a <= 0.0 {
            dst[i] = 0;
            dst[i + 1] = 0;
            dst[i + 2] = 0;
            dst[i + 3] = 0;
            continue;
        }
        let inv = 255.0 / a;
        dst[i] = (buf[i] * inv).round().clamp(0.0, 255.0) as u8;
        dst[i + 1] = (buf[i + 1] * inv).round().clamp(0.0, 255.0) as u8;
        dst[i + 2] = (buf[i + 2] * inv).round().clamp(0.0, 255.0) as u8;
        dst[i + 3] = a.round().clamp(0.0, 255.0) as u8;
    }
}

// ---------------------------------------------------------------------------
// 缩放
// ---------------------------------------------------------------------------

fn lanczos(x: f32, a: f32) -> f32 {
    let ax = x.abs();
    if ax < 1e-8 {
        return 1.0;
    }
    if ax >= a {
        return 0.0;
    }
    let pix = std::f32::consts::PI * x;
    let pix_a = pix / a;
    (pix.sin() / pix) * (pix_a.sin() / pix_a)
}

fn compute_weights(dst_len: usize, src_len: usize, method: u32) -> Vec<Vec<(usize, f32)>> {
    let ratio = src_len as f32 / dst_len as f32;
    let mut all = Vec::with_capacity(dst_len);
    if method == 1 {
        // bilinear（2x2 双线性，不随缩小比例扩核）
        for x in 0..dst_len {
            let center = (x as f32 + 0.5) * ratio - 0.5;
            let i0 = center.floor() as i32;
            let frac = center - i0 as f32;
            let a = i0.clamp(0, src_len as i32 - 1) as usize;
            let b = (i0 + 1).clamp(0, src_len as i32 - 1) as usize;
            if a == b {
                all.push(vec![(a, 1.0)]);
            } else {
                all.push(vec![(a, 1.0 - frac), (b, frac)]);
            }
        }
    } else {
        // lanczos3：缩小时按比例扩核（抗锯齿）
        let filter_scale = ratio.max(1.0);
        let support = 3.0 * filter_scale;
        for x in 0..dst_len {
            let center = (x as f32 + 0.5) * ratio - 0.5;
            let left = (center - support).floor() as i32;
            let right = (center + support).ceil() as i32;
            let mut taps: Vec<(usize, f32)> = Vec::new();
            let mut sum = 0.0f32;
            for i in left..=right {
                let w = lanczos((center - i as f32) / filter_scale, 3.0);
                if w.abs() < 1e-7 {
                    continue;
                }
                let idx = i.clamp(0, src_len as i32 - 1) as usize;
                taps.push((idx, w));
                sum += w;
            }
            if taps.is_empty() || sum.abs() < 1e-6 {
                let idx = center.round().clamp(0.0, src_len as f32 - 1.0) as usize;
                all.push(vec![(idx, 1.0)]);
            } else {
                for t in taps.iter_mut() {
                    t.1 /= sum;
                }
                all.push(taps);
            }
        }
    }
    all
}

fn resample_h(src: &[f32], sw: usize, sh: usize, dw: usize, weights: &[Vec<(usize, f32)>]) -> Vec<f32> {
    let mut out = vec![0f32; dw * sh * 4];
    for y in 0..sh {
        let row = &src[y * sw * 4..(y + 1) * sw * 4];
        for (x, taps) in weights.iter().enumerate() {
            let o = (y * dw + x) * 4;
            let mut acc = [0f32; 4];
            for &(i, w) in taps {
                let s = i * 4;
                acc[0] += row[s] * w;
                acc[1] += row[s + 1] * w;
                acc[2] += row[s + 2] * w;
                acc[3] += row[s + 3] * w;
            }
            out[o..o + 4].copy_from_slice(&acc);
        }
    }
    out
}

fn resample_v(src: &[f32], w: usize, _sh: usize, dh: usize, weights: &[Vec<(usize, f32)>]) -> Vec<f32> {
    let mut out = vec![0f32; w * dh * 4];
    for (y, taps) in weights.iter().enumerate() {
        for x in 0..w {
            let mut acc = [0f32; 4];
            for &(j, wt) in taps {
                let s = (j * w + x) * 4;
                acc[0] += src[s] * wt;
                acc[1] += src[s + 1] * wt;
                acc[2] += src[s + 2] * wt;
                acc[3] += src[s + 3] * wt;
            }
            let o = (y * w + x) * 4;
            out[o..o + 4].copy_from_slice(&acc);
        }
    }
    out
}

pub fn resize_impl(
    src: &[u8],
    sw: usize,
    sh: usize,
    dst: &mut [u8],
    dw: usize,
    dh: usize,
    method: u32,
) -> Result<(), &'static str> {
    if method == 0 {
        for y in 0..dh {
            let sy = (((y as f64 + 0.5) * sh as f64 / dh as f64) as usize).min(sh - 1);
            for x in 0..dw {
                let sx = (((x as f64 + 0.5) * sw as f64 / dw as f64) as usize).min(sw - 1);
                let si = (sy * sw + sx) * 4;
                let di = (y * dw + x) * 4;
                dst[di..di + 4].copy_from_slice(&src[si..si + 4]);
            }
        }
        return Ok(());
    }
    if method != 1 && method != 2 {
        return Err("不支持的缩放算法");
    }
    if sw == dw && sh == dh {
        dst.copy_from_slice(src);
        return Ok(());
    }
    let prem = premul_from_rgba(src);
    let wx = compute_weights(dw, sw, method);
    let tmp = resample_h(&prem, sw, sh, dw, &wx);
    let wy = compute_weights(dh, sh, method);
    let out = resample_v(&tmp, dw, sh, dh, &wy);
    unpremul_to_rgba(&out, dst);
    Ok(())
}

// ---------------------------------------------------------------------------
// 几何变换
// ---------------------------------------------------------------------------

pub(crate) fn quarter_of(angle: f32) -> Option<i32> {
    if !angle.is_finite() {
        return None;
    }
    let a = angle.rem_euclid(360.0);
    let q = ((a / 90.0).round() as i32).rem_euclid(4);
    if (a - q as f32 * 90.0).abs() < 1e-4 {
        Some(q)
    } else {
        None
    }
}

pub fn rotated_size(w: usize, h: usize, angle: f32) -> (usize, usize) {
    match quarter_of(angle) {
        Some(q) => {
            if q % 2 == 1 {
                (h, w)
            } else {
                (w, h)
            }
        }
        None => {
            let rad = angle.to_radians();
            let c = rad.cos().abs();
            let s = rad.sin().abs();
            let dw = (w as f32 * c + h as f32 * s - 1e-4).ceil().max(1.0) as usize;
            let dh = (w as f32 * s + h as f32 * c - 1e-4).ceil().max(1.0) as usize;
            (dw, dh)
        }
    }
}

/// 双线性采样（premultiplied 空间，边界外透明），u/v 为连续源坐标（像素中心在 i+0.5）。
#[inline]
pub(crate) fn sample_bilinear_premul(src: &[u8], sw: usize, sh: usize, u: f32, v: f32, out: &mut [u8]) {
    let fx = u - 0.5;
    let fy = v - 0.5;
    let x0 = fx.floor() as i32;
    let y0 = fy.floor() as i32;
    let tx = fx - x0 as f32;
    let ty = fy - y0 as f32;
    let mut acc = [0f32; 4];
    let xs = [(x0, 1.0 - tx), (x0 + 1, tx)];
    let ys = [(y0, 1.0 - ty), (y0 + 1, ty)];
    for &(yy, wy) in ys.iter() {
        if wy <= 0.0 || yy < 0 || yy >= sh as i32 {
            continue;
        }
        for &(xx, wx) in xs.iter() {
            let w = wx * wy;
            if w <= 0.0 || xx < 0 || xx >= sw as i32 {
                continue;
            }
            let i = (yy as usize * sw + xx as usize) * 4;
            let a = src[i + 3] as f32;
            let f = a / 255.0 * w;
            acc[0] += src[i] as f32 * f;
            acc[1] += src[i + 1] as f32 * f;
            acc[2] += src[i + 2] as f32 * f;
            acc[3] += a * w;
        }
    }
    let a = acc[3];
    if a <= 0.0 {
        out[0] = 0;
        out[1] = 0;
        out[2] = 0;
        out[3] = 0;
        return;
    }
    let inv = 255.0 / a;
    out[0] = (acc[0] * inv).round().clamp(0.0, 255.0) as u8;
    out[1] = (acc[1] * inv).round().clamp(0.0, 255.0) as u8;
    out[2] = (acc[2] * inv).round().clamp(0.0, 255.0) as u8;
    out[3] = a.round().clamp(0.0, 255.0) as u8;
}

/// 以画布中心旋转，输出尺寸 (dw, dh)，画布外透明。可选先水平/垂直翻转（翻转先于旋转）。
pub fn rotate_into(
    src: &[u8],
    sw: usize,
    sh: usize,
    dst: &mut [u8],
    dw: usize,
    dh: usize,
    angle: f32,
    flip_x: bool,
    flip_y: bool,
) {
    if let Some(q) = quarter_of(angle) {
        for y in 0..dh {
            for x in 0..dw {
                let mut cx = x as i32;
                let mut cy = y as i32;
                let mut cw = dw as i32;
                let mut ch = dh as i32;
                for _ in 0..q {
                    let nx = cy;
                    let ny = cw - 1 - cx;
                    cx = nx;
                    cy = ny;
                    std::mem::swap(&mut cw, &mut ch);
                }
                // (cx, cy) 落在旋转前（翻转后）的 w×h 坐标空间
                let mut sx = cx;
                let mut sy = cy;
                if flip_x {
                    sx = sw as i32 - 1 - sx;
                }
                if flip_y {
                    sy = sh as i32 - 1 - sy;
                }
                let di = (y * dw + x) * 4;
                if sx >= 0 && sy >= 0 && sx < sw as i32 && sy < sh as i32 {
                    let si = (sy as usize * sw + sx as usize) * 4;
                    dst[di..di + 4].copy_from_slice(&src[si..si + 4]);
                } else {
                    dst[di..di + 4].copy_from_slice(&[0, 0, 0, 0]);
                }
            }
        }
        return;
    }
    let rad = angle.to_radians();
    let (s, c) = (rad.sin(), rad.cos());
    let hw = sw as f32 * 0.5;
    let hh = sh as f32 * 0.5;
    let odw = dw as f32 * 0.5;
    let odh = dh as f32 * 0.5;
    for y in 0..dh {
        for x in 0..dw {
            let ox = x as f32 + 0.5 - odw;
            let oy = y as f32 + 0.5 - odh;
            let mut u = hw + ox * c + oy * s;
            let mut v = hh - ox * s + oy * c;
            if flip_x {
                u = sw as f32 - u;
            }
            if flip_y {
                v = sh as f32 - v;
            }
            let di = (y * dw + x) * 4;
            sample_bilinear_premul(src, sw, sh, u, v, &mut dst[di..di + 4]);
        }
    }
}

pub fn rotate_flip_impl(
    src: &[u8],
    sw: usize,
    sh: usize,
    dst: &mut [u8],
    dw: usize,
    dh: usize,
    angle: f32,
    flip_x: bool,
    flip_y: bool,
) -> Result<(), &'static str> {
    if !angle.is_finite() {
        return Err("旋转角度无效");
    }
    rotate_into(src, sw, sh, dst, dw, dh, angle, flip_x, flip_y);
    Ok(())
}

pub fn orient_impl(
    src: &[u8],
    sw: usize,
    sh: usize,
    dst: &mut [u8],
    dw: usize,
    dh: usize,
    orientation: u32,
) -> Result<(), &'static str> {
    let swap = matches!(orientation, 5 | 6 | 7 | 8);
    let (ew, eh) = if swap { (sh, sw) } else { (sw, sh) };
    if dw != ew || dh != eh {
        return Err("方向校正输出尺寸不匹配");
    }
    for y in 0..dh {
        for x in 0..dw {
            let (sx, sy) = match orientation {
                1 => (x, y),
                2 => (sw - 1 - x, y),
                3 => (sw - 1 - x, sh - 1 - y),
                4 => (x, sh - 1 - y),
                5 => (y, x),
                6 => (y, sh - 1 - x),
                7 => (sw - 1 - y, sh - 1 - x),
                8 => (sw - 1 - y, x),
                _ => return Err("不支持的 EXIF 方向值"),
            };
            if sx >= sw || sy >= sh {
                return Err("方向校正坐标越界");
            }
            let si = (sy * sw + sx) * 4;
            let di = (y * dw + x) * 4;
            dst[di..di + 4].copy_from_slice(&src[si..si + 4]);
        }
    }
    Ok(())
}

pub fn crop_rotate_impl(
    src: &[u8],
    sw: usize,
    sh: usize,
    dst: &mut [u8],
    x0: i32,
    y0: i32,
    cw: usize,
    ch: usize,
    angle: f32,
) -> Result<(), &'static str> {
    if !angle.is_finite() {
        return Err("旋转角度无效");
    }
    let copy_rect = |buf: &[u8], bw: usize, bh: usize, dst: &mut [u8]| {
        for y in 0..ch {
            for x in 0..cw {
                let sx = x0 + x as i32;
                let sy = y0 + y as i32;
                let di = (y * cw + x) * 4;
                if sx >= 0 && sy >= 0 && sx < bw as i32 && sy < bh as i32 {
                    let si = (sy as usize * bw + sx as usize) * 4;
                    dst[di..di + 4].copy_from_slice(&buf[si..si + 4]);
                } else {
                    dst[di..di + 4].copy_from_slice(&[0, 0, 0, 0]);
                }
            }
        }
    };
    if quarter_of(angle) == Some(0) {
        copy_rect(src, sw, sh, dst);
        return Ok(());
    }
    let mut rot = vec![0u8; sw * sh * 4];
    rotate_into(src, sw, sh, &mut rot, sw, sh, angle, false, false);
    copy_rect(&rot, sw, sh, dst);
    Ok(())
}

pub fn crop_trim_impl(
    src: &[u8],
    sw: usize,
    sh: usize,
    dst: &mut [u8],
    angle: f32,
) -> Result<Option<(usize, usize)>, &'static str> {
    if !angle.is_finite() {
        return Err("旋转角度无效");
    }
    let rot_storage;
    let buf: &[u8] = if quarter_of(angle) == Some(0) {
        src
    } else {
        let mut rot = vec![0u8; sw * sh * 4];
        rotate_into(src, sw, sh, &mut rot, sw, sh, angle, false, false);
        rot_storage = rot;
        &rot_storage
    };
    let w = sw;
    let h = sh;
    let corners = [(0usize, 0usize), (w - 1, 0), (0, h - 1), (w - 1, h - 1)];
    let mut transparent_bg = false;
    let mut colors: Vec<[u8; 3]> = Vec::new();
    for &(cx, cy) in corners.iter() {
        let i = (cy * w + cx) * 4;
        if buf[i + 3] <= 8 {
            transparent_bg = true;
        } else {
            colors.push([buf[i], buf[i + 1], buf[i + 2]]);
        }
    }
    let is_bg = |x: usize, y: usize| -> bool {
        let i = (y * w + x) * 4;
        let a = buf[i + 3];
        if transparent_bg && a <= 8 {
            return true;
        }
        if a >= 247 {
            for c in colors.iter() {
                if (buf[i] as i32 - c[0] as i32).abs() <= 16
                    && (buf[i + 1] as i32 - c[1] as i32).abs() <= 16
                    && (buf[i + 2] as i32 - c[2] as i32).abs() <= 16
                {
                    return true;
                }
            }
        }
        false
    };
    let row_bg = |y: usize| -> bool { (0..w).all(|x| is_bg(x, y)) };
    let col_bg = |x: usize, y0: usize, y1: usize| -> bool { (y0..=y1).all(|y| is_bg(x, y)) };
    let mut top = 0usize;
    while top < h && row_bg(top) {
        top += 1;
    }
    if top >= h {
        return Ok(None);
    }
    let mut bottom = h - 1;
    while bottom > top && row_bg(bottom) {
        bottom -= 1;
    }
    let mut left = 0usize;
    while left + 1 < w && col_bg(left, top, bottom) {
        left += 1;
    }
    if col_bg(left, top, bottom) {
        // 该列仍为背景但已到边界：仅剩单列且全为背景（正常不会发生）
        if left + 1 >= w {
            return Ok(None);
        }
    }
    let mut right = w - 1;
    while right > left && col_bg(right, top, bottom) {
        right -= 1;
    }
    let rw = right - left + 1;
    let rh = bottom - top + 1;
    if dst.len() < rw * rh * 4 {
        return Err("裁剪输出缓冲区不足");
    }
    for y in 0..rh {
        let si = ((top + y) * w + left) * 4;
        let di = y * rw * 4;
        dst[di..di + rw * 4].copy_from_slice(&buf[si..si + rw * 4]);
    }
    Ok(Some((rw, rh)))
}

pub fn fill_solid_impl(dst: &mut [u8], rgba: u32) {
    let px = unpack_rgba(rgba);
    for chunk in dst.chunks_exact_mut(4) {
        chunk.copy_from_slice(&px);
    }
}

pub fn canvas_place_impl(
    src: &[u8],
    sw: usize,
    sh: usize,
    dst: &mut [u8],
    dw: usize,
    dh: usize,
    off_x: i32,
    off_y: i32,
    rgba: u32,
) {
    fill_solid_impl(dst, rgba);
    for sy in 0..sh {
        let ty = sy as i32 + off_y;
        if ty < 0 || ty >= dh as i32 {
            continue;
        }
        for sx in 0..sw {
            let tx = sx as i32 + off_x;
            if tx < 0 || tx >= dw as i32 {
                continue;
            }
            let si = (sy * sw + sx) * 4;
            let di = (ty as usize * dw + tx as usize) * 4;
            blend_over(&mut dst[di..di + 4], &src[si..si + 4], 1.0);
        }
    }
}

pub fn fill_gradient_impl(dst: &mut [u8], w: usize, h: usize, c1: u32, c2: u32, angle: f32) {
    let a = unpack_rgba(c1);
    let b = unpack_rgba(c2);
    let rad = angle.to_radians();
    let (s, c) = (rad.sin(), rad.cos());
    let half_w = w as f32 * 0.5;
    let half_h = h as f32 * 0.5;
    let extent = half_w * c.abs() + half_h * s.abs();
    let pmin = -extent;
    let range = (2.0 * extent).max(1e-6);
    for y in 0..h {
        for x in 0..w {
            let px = x as f32 + 0.5 - half_w;
            let py = y as f32 + 0.5 - half_h;
            let p = px * c + py * s;
            let t = ((p - pmin) / range).clamp(0.0, 1.0);
            let di = (y * w + x) * 4;
            for ch in 0..4 {
                let v = a[ch] as f32 + (b[ch] as f32 - a[ch] as f32) * t;
                dst[di + ch] = v.round().clamp(0.0, 255.0) as u8;
            }
        }
    }
}

const fn build_f255() -> [f32; 256] {
    let mut t = [0f32; 256];
    let mut i = 0usize;
    while i < 256 {
        t[i] = (i as f32) / 255.0;
        i += 1;
    }
    t
}

/// a/255 的精确 f32 表（与运行时 `a as f32 / 255.0` 逐位一致，避免逐像素除法）。
pub(crate) static F255: [f32; 256] = build_f255();

#[inline(always)]
fn blend_px(dst: &mut [u8], di: usize, src: &[u8], si: usize, op: f32, opaque_full: bool) {
    let a = src[si + 3];
    if a == 0 {
        return;
    }
    if a == 255 && opaque_full {
        dst[di] = src[si];
        dst[di + 1] = src[si + 1];
        dst[di + 2] = src[si + 2];
        dst[di + 3] = 255;
        return;
    }
    let sa = F255[a as usize] * op;
    if sa <= 0.0 {
        return;
    }
    let da_byte = dst[di + 3];
    if da_byte == 255 {
        // 不透明画布快路径（与通用公式逐位等价：da=1 ⇒ out_a=1、alpha 保持 255）
        let inv = 1.0 - sa;
        dst[di] = ((src[si] as f32 * sa + dst[di] as f32 * inv).round()).clamp(0.0, 255.0) as u8;
        dst[di + 1] = ((src[si + 1] as f32 * sa + dst[di + 1] as f32 * inv).round()).clamp(0.0, 255.0) as u8;
        dst[di + 2] = ((src[si + 2] as f32 * sa + dst[di + 2] as f32 * inv).round()).clamp(0.0, 255.0) as u8;
        return;
    }
    let da = da_byte as f32 / 255.0;
    let out_a = sa + da * (1.0 - sa);
    if out_a <= 0.0 {
        dst[di] = 0;
        dst[di + 1] = 0;
        dst[di + 2] = 0;
        dst[di + 3] = 0;
        return;
    }
    let inv = 1.0 / out_a;
    let da_inv = da * (1.0 - sa);
    dst[di] = ((src[si] as f32 * sa + dst[di] as f32 * da_inv) * inv).round().clamp(0.0, 255.0) as u8;
    dst[di + 1] = ((src[si + 1] as f32 * sa + dst[di + 1] as f32 * da_inv) * inv).round().clamp(0.0, 255.0) as u8;
    dst[di + 2] = ((src[si + 2] as f32 * sa + dst[di + 2] as f32 * da_inv) * inv).round().clamp(0.0, 255.0) as u8;
    dst[di + 3] = (out_a * 255.0).round().clamp(0.0, 255.0) as u8;
}

pub fn composite_impl(
    dst: &mut [u8],
    dw: usize,
    dh: usize,
    src: &[u8],
    sw: usize,
    sh: usize,
    dx: i32,
    dy: i32,
    opacity: f32,
) {
    let op = opacity.clamp(0.0, 1.0);
    if op <= 0.0 {
        return;
    }
    let dx64 = dx as i64;
    let dy64 = dy as i64;
    let sx0 = (-dx64).clamp(0, sw as i64) as usize;
    let sy0 = (-dy64).clamp(0, sh as i64) as usize;
    let sx1 = (dw as i64 - dx64).clamp(0, sw as i64) as usize;
    let sy1 = (dh as i64 - dy64).clamp(0, sh as i64) as usize;
    if sx0 >= sx1 || sy0 >= sy1 {
        return;
    }
    let opaque_full = op >= 1.0;
    for sy in sy0..sy1 {
        let ty = (sy as i64 + dy64) as usize;
        let srow = sy * sw * 4;
        let drow = ty * dw * 4;
        for sx in sx0..sx1 {
            let tx = (sx as i64 + dx64) as usize;
            blend_px(dst, drow + tx * 4, src, srow + sx * 4, op, opaque_full);
        }
    }
}

/// 稀疏行合成：rows[y] = (x_start, x_end) 为非透明列范围（左闭右开），跳过整行透明与行内透明区。
pub(crate) fn composite_rows_impl(
    dst: &mut [u8],
    dw: usize,
    dh: usize,
    src: &[u8],
    sw: usize,
    sh: usize,
    dx: i32,
    dy: i32,
    opacity: f32,
    rows: &[(usize, usize)],
) {
    let op = opacity.clamp(0.0, 1.0);
    if op <= 0.0 {
        return;
    }
    let dx64 = dx as i64;
    let dy64 = dy as i64;
    let clip_x0 = (-dx64).clamp(0, sw as i64) as usize;
    let clip_x1 = (dw as i64 - dx64).clamp(0, sw as i64) as usize;
    let clip_y0 = (-dy64).clamp(0, sh as i64) as usize;
    let clip_y1 = (dh as i64 - dy64).clamp(0, sh as i64) as usize;
    if clip_x0 >= clip_x1 || clip_y0 >= clip_y1 {
        return;
    }
    let opaque_full = op >= 1.0;
    for sy in clip_y0..clip_y1 {
        let (rx0, rx1) = rows[sy];
        let sx0 = rx0.max(clip_x0);
        let sx1 = rx1.min(clip_x1);
        if sx0 >= sx1 {
            continue;
        }
        let ty = (sy as i64 + dy64) as usize;
        let srow = sy * sw * 4;
        let drow = ty * dw * 4;
        for sx in sx0..sx1 {
            let tx = (sx as i64 + dx64) as usize;
            blend_px(dst, drow + tx * 4, src, srow + sx * 4, op, opaque_full);
        }
    }
}

pub fn flatten_alpha_impl(src: &[u8], dst: &mut [u8], w: usize, h: usize, rgba: u32) {
    let bg = unpack_rgba(rgba);
    for i in 0..w * h {
        let di = i * 4;
        dst[di..di + 4].copy_from_slice(&bg);
        blend_over(&mut dst[di..di + 4], &src[di..di + 4], 1.0);
    }
}

pub fn mul_alpha_impl(px: &mut [u8], mask: &[u8]) {
    for i in 0..mask.len() {
        let a = px[i * 4 + 3] as u32;
        px[i * 4 + 3] = ((a * mask[i] as u32 + 127) / 255) as u8;
    }
}

// ---------------------------------------------------------------------------
// 高斯模糊
// ---------------------------------------------------------------------------

fn boxes_for_gauss(sigma: f32, n: usize) -> Vec<usize> {
    let n_f = n as f64;
    let s = sigma as f64;
    let w_ideal = ((12.0 * s * s / n_f + 1.0).sqrt()).floor() as i32;
    let wl = if w_ideal % 2 == 0 { (w_ideal - 1).max(1) } else { w_ideal.max(1) };
    let wu = wl + 2;
    let m_ideal = (12.0 * s * s - n_f * (wl * wl) as f64 - 4.0 * n_f * wl as f64 - 3.0 * n_f)
        / (-4.0 * wl as f64 - 4.0);
    let m = m_ideal.round() as i32;
    (0..n)
        .map(|i| if (i as i32) < m { wl as usize } else { wu as usize })
        .collect()
}

fn box_blur_h(src: &[f32], dst: &mut [f32], w: usize, h: usize, r: usize) {
    let inv = 1.0 / (2 * r + 1) as f32;
    for y in 0..h {
        let row = &src[y * w..(y + 1) * w];
        let mut sum = 0f32;
        for k in -(r as i32)..=(r as i32) {
            let i = k.clamp(0, w as i32 - 1) as usize;
            sum += row[i];
        }
        dst[y * w] = sum * inv;
        for x in 1..w {
            let add = (x as i32 + r as i32).clamp(0, w as i32 - 1) as usize;
            let sub = (x as i32 - r as i32 - 1).clamp(0, w as i32 - 1) as usize;
            sum += row[add] - row[sub];
            dst[y * w + x] = sum * inv;
        }
    }
}

fn box_blur_v(src: &[f32], dst: &mut [f32], w: usize, h: usize, r: usize) {
    let inv = 1.0 / (2 * r + 1) as f32;
    for x in 0..w {
        let mut sum = 0f32;
        for k in -(r as i32)..=(r as i32) {
            let j = k.clamp(0, h as i32 - 1) as usize;
            sum += src[j * w + x];
        }
        dst[x] = sum * inv;
        for y in 1..h {
            let add = (y as i32 + r as i32).clamp(0, h as i32 - 1) as usize;
            let sub = (y as i32 - r as i32 - 1).clamp(0, h as i32 - 1) as usize;
            sum += src[add * w + x] - src[sub * w + x];
            dst[y * w + x] = sum * inv;
        }
    }
}

/// 单通道平面高斯模糊（边界 clamp），sigma 为像素标准差。
pub(crate) fn blur_plane(src: &[f32], w: usize, h: usize, sigma: f32) -> Vec<f32> {
    if sigma <= 0.0 || w == 0 || h == 0 {
        return src.to_vec();
    }
    if sigma > 8.0 {
        let mut cur = src.to_vec();
        for b in boxes_for_gauss(sigma, 3) {
            let r = (b - 1) / 2;
            if r == 0 {
                continue;
            }
            let mut tmp = vec![0f32; w * h];
            box_blur_h(&cur, &mut tmp, w, h, r);
            let mut tmp2 = vec![0f32; w * h];
            box_blur_v(&tmp, &mut tmp2, w, h, r);
            cur = tmp2;
        }
        return cur;
    }
    let radius = ((sigma * 3.0).ceil() as usize).max(1);
    let mut kernel = Vec::with_capacity(2 * radius + 1);
    let mut sum = 0f32;
    let denom = 2.0 * sigma * sigma;
    for i in -(radius as i32)..=(radius as i32) {
        let x = i as f32;
        let v = (-(x * x) / denom).exp();
        kernel.push(v);
        sum += v;
    }
    for v in kernel.iter_mut() {
        *v /= sum;
    }
    let mut tmp = vec![0f32; w * h];
    for y in 0..h {
        for x in 0..w {
            let mut acc = 0f32;
            for (k, &kv) in kernel.iter().enumerate() {
                let sx = (x as i32 + k as i32 - radius as i32).clamp(0, w as i32 - 1) as usize;
                acc += src[y * w + sx] * kv;
            }
            tmp[y * w + x] = acc;
        }
    }
    let mut out = vec![0f32; w * h];
    for y in 0..h {
        for x in 0..w {
            let mut acc = 0f32;
            for (k, &kv) in kernel.iter().enumerate() {
                let sy = (y as i32 + k as i32 - radius as i32).clamp(0, h as i32 - 1) as usize;
                acc += tmp[sy * w + x] * kv;
            }
            out[y * w + x] = acc;
        }
    }
    out
}

pub fn blur_rgba_impl(src: &[u8], w: usize, h: usize, dst: &mut [u8], sigma: f32) {
    if sigma <= 0.0 {
        dst.copy_from_slice(src);
        return;
    }
    let n = w * h;
    let prem = premul_from_rgba(src);
    let mut planes: Vec<Vec<f32>> = (0..4)
        .map(|c| {
            let mut p = vec![0f32; n];
            for i in 0..n {
                p[i] = prem[i * 4 + c];
            }
            blur_plane(&p, w, h, sigma)
        })
        .collect();
    let mut out = vec![0f32; n * 4];
    for i in 0..n {
        for c in 0..4 {
            out[i * 4 + c] = planes[c][i];
        }
    }
    // 释放平面内存
    planes.clear();
    unpremul_to_rgba(&out, dst);
}
