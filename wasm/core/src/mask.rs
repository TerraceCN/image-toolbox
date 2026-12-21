//! 蒙版与色度抠图操作。蒙版为单通道 u8：0 透明 / 255 保留。

use crate::pixels::blur_plane;

pub fn chroma_key_impl(
    rgba: &mut [u8],
    w: usize,
    h: usize,
    mask: &mut [u8],
    key: [u8; 3],
    tolerance: f32,
    spill: f32,
) -> Result<(), &'static str> {
    if !(0.0..=100.0).contains(&tolerance) || !(0.0..=100.0).contains(&spill) {
        return Err("色度容差与去溢色强度必须在 0..100 之间");
    }
    const MAXD: f32 = 441.67296; // sqrt(3)*255
    let thr = tolerance / 100.0 * MAXD;
    let spill_frac = spill / 100.0;
    let spill_range = 0.35 * MAXD;
    for i in 0..w * h {
        let o = i * 4;
        let r = rgba[o] as f32;
        let g = rgba[o + 1] as f32;
        let b = rgba[o + 2] as f32;
        let dr = r - key[0] as f32;
        let dg = g - key[1] as f32;
        let db = b - key[2] as f32;
        let d = (dr * dr + dg * dg + db * db).sqrt();
        if d <= thr {
            mask[i] = 0;
            continue;
        }
        mask[i] = 255;
        if spill_frac > 0.0 {
            let prox = ((spill_range - (d - thr)) / spill_range).clamp(0.0, 1.0);
            let s = spill_frac * prox;
            if s > 0.0 {
                let luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
                rgba[o] = (r + (luma - r) * s).round().clamp(0.0, 255.0) as u8;
                rgba[o + 1] = (g + (luma - g) * s).round().clamp(0.0, 255.0) as u8;
                rgba[o + 2] = (b + (luma - b) * s).round().clamp(0.0, 255.0) as u8;
            }
        }
    }
    Ok(())
}

fn stamp_disc(mask: &mut [u8], w: usize, h: usize, cx: f32, cy: f32, r: f32, add: bool) {
    let x0 = ((cx - r - 1.0).floor().max(0.0)) as usize;
    let y0 = ((cy - r - 1.0).floor().max(0.0)) as usize;
    let x1 = ((cx + r + 1.0).ceil().min(w as f32 - 1.0)).max(0.0) as usize;
    let y1 = ((cy + r + 1.0).ceil().min(h as f32 - 1.0)).max(0.0) as usize;
    if cx + r + 1.0 < 0.0 || cy + r + 1.0 < 0.0 || x0 >= w || y0 >= h {
        return;
    }
    for y in y0..=y1.min(h - 1) {
        for x in x0..=x1.min(w - 1) {
            let dx = (x as f32 + 0.5) - cx;
            let dy = (y as f32 + 0.5) - cy;
            let d = (dx * dx + dy * dy).sqrt();
            let cov = (r + 0.5 - d).clamp(0.0, 1.0);
            if cov <= 0.0 {
                continue;
            }
            let v = (cov * 255.0).round() as u8;
            let i = y * w + x;
            if add {
                if v > mask[i] {
                    mask[i] = v;
                }
            } else {
                let inv = 255 - v;
                if inv < mask[i] {
                    mask[i] = inv;
                }
            }
        }
    }
}

pub fn stroke_impl(
    mask: &mut [u8],
    w: usize,
    h: usize,
    add: bool,
    radius: f32,
    points: &[(f32, f32)],
) -> Result<(), &'static str> {
    if !radius.is_finite() || radius <= 0.0 {
        return Err("笔刷半径必须大于 0");
    }
    if points.is_empty() {
        return Ok(());
    }
    for p in points {
        if !p.0.is_finite() || !p.1.is_finite() {
            return Err("笔刷坐标无效");
        }
    }
    if points.len() == 1 {
        stamp_disc(mask, w, h, points[0].0, points[0].1, radius, add);
        return Ok(());
    }
    let step = (radius * 0.35).max(0.75);
    for seg in points.windows(2) {
        let (x0, y0) = seg[0];
        let (x1, y1) = seg[1];
        let len = ((x1 - x0).powi(2) + (y1 - y0).powi(2)).sqrt();
        let steps = (len / step).ceil().max(1.0) as usize;
        for i in 0..=steps {
            let t = i as f32 / steps as f32;
            stamp_disc(mask, w, h, x0 + (x1 - x0) * t, y0 + (y1 - y0) * t, radius, add);
        }
    }
    Ok(())
}

fn edt_1d(f: &[f32], n: usize, d: &mut [f32], v: &mut [usize], z: &mut [f32]) {
    let mut k: usize = 0;
    let mut started = false;
    for q in 0..n {
        if !f[q].is_finite() || f[q] >= 1e11 {
            continue;
        }
        if !started {
            started = true;
            k = 0;
            v[0] = q;
            z[0] = f32::NEG_INFINITY;
            z[1] = f32::INFINITY;
            continue;
        }
        loop {
            let p = v[k];
            let s = ((f[q] + (q * q) as f32) - (f[p] + (p * p) as f32))
                / (2.0 * (q as f32 - p as f32));
            if s <= z[k] && k > 0 {
                k -= 1;
                continue;
            }
            if s <= z[k] {
                v[0] = q;
                break;
            }
            k += 1;
            v[k] = q;
            z[k] = s;
            z[k + 1] = f32::INFINITY;
            break;
        }
    }
    if !started {
        for i in 0..n {
            d[i] = f32::INFINITY;
        }
        return;
    }
    let mut kk = 0usize;
    for q in 0..n {
        while z[kk + 1] < q as f32 {
            kk += 1;
        }
        let p = v[kk];
        let diff = q as f32 - p as f32;
        d[q] = diff * diff + f[p];
    }
}

fn distance_to_features(feature: &[bool], w: usize, h: usize) -> Vec<f32> {
    let n = w * h;
    let mut f = vec![f32::INFINITY; n];
    let mut any = false;
    for i in 0..n {
        if feature[i] {
            f[i] = 0.0;
            any = true;
        }
    }
    if !any {
        return vec![f32::INFINITY; n];
    }
    let maxdim = w.max(h);
    let mut d = vec![0f32; maxdim];
    let mut v = vec![0usize; maxdim];
    let mut z = vec![0f32; maxdim + 1];
    for x in 0..w {
        let col: Vec<f32> = (0..h).map(|y| f[y * w + x]).collect();
        edt_1d(&col, h, &mut d[..h], &mut v[..h], &mut z[..h + 1]);
        for y in 0..h {
            f[y * w + x] = d[y];
        }
    }
    for y in 0..h {
        let row_start = y * w;
        let tmp: Vec<f32> = f[row_start..row_start + w].to_vec();
        edt_1d(&tmp, w, &mut d[..w], &mut v[..w], &mut z[..w + 1]);
        f[row_start..row_start + w].copy_from_slice(&d[..w]);
    }
    for val in f.iter_mut() {
        *val = val.max(0.0).sqrt();
    }
    f
}

pub fn expand_impl(mask: &mut [u8], w: usize, h: usize, expand: f32) {
    if expand.abs() < 1e-3 {
        return;
    }
    let n = w * h;
    if expand > 0.0 {
        let feature: Vec<bool> = mask.iter().map(|&v| v >= 128).collect();
        let dist = distance_to_features(&feature, w, h);
        for i in 0..n {
            if feature[i] {
                continue;
            }
            let ramp = ((expand + 1.0 - dist[i]).clamp(0.0, 1.0) * 255.0).round() as u8;
            if ramp > mask[i] {
                mask[i] = ramp;
            }
        }
    } else {
        let s = -expand;
        let feature: Vec<bool> = mask.iter().map(|&v| v < 128).collect();
        let dist = distance_to_features(&feature, w, h);
        for i in 0..n {
            if feature[i] {
                continue;
            }
            if dist[i].is_finite() {
                let ramp = ((dist[i] - s).clamp(0.0, 1.0) * 255.0).round() as u8;
                if ramp < mask[i] {
                    mask[i] = ramp;
                }
            }
        }
    }
}

pub fn smooth_impl(mask: &mut [u8], w: usize, h: usize, radius: f32) {
    if radius <= 0.0 {
        return;
    }
    let plane: Vec<f32> = mask.iter().map(|&v| v as f32).collect();
    let blurred = blur_plane(&plane, w, h, radius);
    let s = 0.6 * 127.5 / radius.max(0.5);
    for i in 0..w * h {
        let v = 127.5 + 127.5 * ((blurred[i] - 127.5) / s).tanh();
        mask[i] = v.round().clamp(0.0, 255.0) as u8;
    }
}

pub fn feather_impl(mask: &mut [u8], w: usize, h: usize, radius: f32) {
    if radius <= 0.0 {
        return;
    }
    let plane: Vec<f32> = mask.iter().map(|&v| v as f32).collect();
    let blurred = blur_plane(&plane, w, h, radius);
    for i in 0..w * h {
        mask[i] = blurred[i].round().clamp(0.0, 255.0) as u8;
    }
}

pub fn mask_from_rgba_impl(src: &[u8], w: usize, h: usize, mode: u32) -> Vec<u8> {
    let n = w * h;
    let use_alpha = match mode {
        1 => true,
        2 => false,
        _ => (0..n).any(|i| src[i * 4 + 3] < 255),
    };
    let mut out = vec![0u8; n];
    if use_alpha {
        for i in 0..n {
            out[i] = src[i * 4 + 3];
        }
    } else {
        for i in 0..n {
            let r = src[i * 4] as f32;
            let g = src[i * 4 + 1] as f32;
            let b = src[i * 4 + 2] as f32;
            out[i] = (0.299 * r + 0.587 * g + 0.114 * b).round().clamp(0.0, 255.0) as u8;
        }
    }
    out
}

// ---------------------------------------------------------------------------
// 灰度 PNG（蒙版导出）
// ---------------------------------------------------------------------------

pub(crate) fn crc32(data: &[u8]) -> u32 {
    let mut table = [0u32; 256];
    for (i, t) in table.iter_mut().enumerate() {
        let mut c = i as u32;
        for _ in 0..8 {
            c = if c & 1 != 0 {
                0xEDB8_8320 ^ (c >> 1)
            } else {
                c >> 1
            };
        }
        *t = c;
    }
    let mut crc = 0xFFFF_FFFFu32;
    for &b in data {
        crc = table[((crc ^ b as u32) & 0xFF) as usize] ^ (crc >> 8);
    }
    crc ^ 0xFFFF_FFFF
}

pub(crate) fn png_chunk(out: &mut Vec<u8>, kind: &[u8; 4], data: &[u8]) {
    out.extend_from_slice(&(data.len() as u32).to_be_bytes());
    let start = out.len();
    out.extend_from_slice(kind);
    out.extend_from_slice(data);
    let crc = crc32(&out[start..]);
    out.extend_from_slice(&crc.to_be_bytes());
}

pub fn encode_gray_png(mask: &[u8], w: usize, h: usize, compression: u8) -> Result<Vec<u8>, &'static str> {
    if mask.len() < w * h {
        return Err("蒙版数据长度不足");
    }
    let mut out = Vec::with_capacity(w * h / 2 + 128);
    out.extend_from_slice(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]);
    let mut ihdr = Vec::with_capacity(13);
    ihdr.extend_from_slice(&(w as u32).to_be_bytes());
    ihdr.extend_from_slice(&(h as u32).to_be_bytes());
    ihdr.extend_from_slice(&[8, 0, 0, 0, 0]); // 8bit 灰度，无隔行
    png_chunk(&mut out, b"IHDR", &ihdr);
    let mut raw = Vec::with_capacity(h * (w + 1));
    for y in 0..h {
        raw.push(0); // filter: None
        raw.extend_from_slice(&mask[y * w..(y + 1) * w]);
    }
    let level = compression.min(10);
    let compressed = miniz_oxide::deflate::compress_to_vec_zlib(&raw, level);
    png_chunk(&mut out, b"IDAT", &compressed);
    png_chunk(&mut out, b"IEND", &[]);
    Ok(out)
}
