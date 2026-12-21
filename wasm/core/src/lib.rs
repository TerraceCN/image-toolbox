//! 影栈 image-toolbox WASM 内核：像素几何、重采样、蒙版、文字排版/水印合成、
//! BMP 编解码、EXIF TIFF 读写与隐私清理、ICC/EXIF 容器段嵌入。
//!
//! 接口约定（与 wasm/index.ts 对应）：
//! - 所有返回 i32 的函数：0（或 >0，视函数而定）表示成功，<0 表示失败，
//!   失败时 OUT 缓冲区里是 UTF-8 中文错误消息。
//! - 变长输出写入全局 OUT 缓冲区，通过 out_ptr()/out_len() 读取（调用方需在下一次
//!   调用前复制）。
//! - 输入缓冲区由 JS 侧 alloc/dealloc 分配，内核不持有其所有权。

mod bmp;
mod cache;
mod exif;
mod mask;
mod pixels;
mod png;
mod text;

use std::ptr::addr_of_mut;

static mut OUT: Vec<u8> = Vec::new();

fn set_out(v: Vec<u8>) {
    unsafe {
        *addr_of_mut!(OUT) = v;
    }
}

fn set_out_str(s: &str) {
    set_out(s.as_bytes().to_vec());
}

/// 记录错误消息并返回负错误码。
fn fail(msg: &str) -> i32 {
    set_out_str(msg);
    -1
}

/// 成功并写入输出。
fn ok_out(v: Vec<u8>) -> i32 {
    set_out(v);
    0
}

unsafe fn in_slice<'a>(ptr: u32, len: usize) -> &'a [u8] {
    if len == 0 || ptr == 0 {
        &[]
    } else {
        std::slice::from_raw_parts(ptr as *const u8, len)
    }
}

unsafe fn in_slice_mut<'a>(ptr: u32, len: usize) -> &'a mut [u8] {
    if len == 0 || ptr == 0 {
        &mut []
    } else {
        std::slice::from_raw_parts_mut(ptr as *mut u8, len)
    }
}

#[no_mangle]
pub extern "C" fn core_version() -> u32 {
    1
}

#[no_mangle]
pub extern "C" fn alloc(len: u32) -> u32 {
    let size = if len == 0 { 1 } else { len as usize };
    let layout = match std::alloc::Layout::from_size_align(size, 1) {
        Ok(l) => l,
        Err(_) => return 0,
    };
    unsafe { std::alloc::alloc(layout) as u32 }
}

#[no_mangle]
pub extern "C" fn dealloc(ptr: u32, len: u32) {
    if ptr == 0 {
        return;
    }
    let size = if len == 0 { 1 } else { len as usize };
    if let Ok(layout) = std::alloc::Layout::from_size_align(size, 1) {
        unsafe { std::alloc::dealloc(ptr as *mut u8, layout) };
    }
}

#[no_mangle]
pub extern "C" fn out_ptr() -> u32 {
    unsafe { (*std::ptr::addr_of!(OUT)).as_ptr() as u32 }
}

#[no_mangle]
pub extern "C" fn out_len() -> u32 {
    unsafe { (*std::ptr::addr_of!(OUT)).len() as u32 }
}

// ---------------------------------------------------------------------------
// 像素几何与合成
// ---------------------------------------------------------------------------

#[no_mangle]
pub extern "C" fn resize(
    src: u32,
    sw: u32,
    sh: u32,
    dst: u32,
    dw: u32,
    dh: u32,
    method: u32,
) -> i32 {
    let (sw, sh) = match pixels::check_dims(sw, sh) {
        Ok(v) => v,
        Err(e) => return fail(e),
    };
    let (dw, dh) = match pixels::check_dims(dw, dh) {
        Ok(v) => v,
        Err(e) => return fail(e),
    };
    let s = unsafe { in_slice(src, sw * sh * 4) };
    let d = unsafe { in_slice_mut(dst, dw * dh * 4) };
    match pixels::resize_impl(s, sw, sh, d, dw, dh, method) {
        Ok(()) => 0,
        Err(e) => fail(e),
    }
}

#[no_mangle]
pub extern "C" fn rotated_size(w: u32, h: u32, angle: f32, out_dims: u32) -> i32 {
    let (w, h) = match pixels::check_dims(w, h) {
        Ok(v) => v,
        Err(e) => return fail(e),
    };
    let (dw, dh) = pixels::rotated_size(w, h, angle);
    let out = unsafe { in_slice_mut(out_dims, 8) };
    out[0..4].copy_from_slice(&(dw as u32).to_le_bytes());
    out[4..8].copy_from_slice(&(dh as u32).to_le_bytes());
    0
}

#[no_mangle]
pub extern "C" fn orient(
    src: u32,
    sw: u32,
    sh: u32,
    dst: u32,
    dw: u32,
    dh: u32,
    orientation: u32,
) -> i32 {
    let (sw, sh) = match pixels::check_dims(sw, sh) {
        Ok(v) => v,
        Err(e) => return fail(e),
    };
    let (dw, dh) = match pixels::check_dims(dw, dh) {
        Ok(v) => v,
        Err(e) => return fail(e),
    };
    let s = unsafe { in_slice(src, sw * sh * 4) };
    let d = unsafe { in_slice_mut(dst, dw * dh * 4) };
    match pixels::orient_impl(s, sw, sh, d, dw, dh, orientation) {
        Ok(()) => 0,
        Err(e) => fail(e),
    }
}

#[no_mangle]
pub extern "C" fn rotate_flip(
    src: u32,
    sw: u32,
    sh: u32,
    dst: u32,
    dw: u32,
    dh: u32,
    angle: f32,
    flip_x: u32,
    flip_y: u32,
) -> i32 {
    let (sw, sh) = match pixels::check_dims(sw, sh) {
        Ok(v) => v,
        Err(e) => return fail(e),
    };
    let (dw, dh) = match pixels::check_dims(dw, dh) {
        Ok(v) => v,
        Err(e) => return fail(e),
    };
    let s = unsafe { in_slice(src, sw * sh * 4) };
    let d = unsafe { in_slice_mut(dst, dw * dh * 4) };
    match pixels::rotate_flip_impl(s, sw, sh, d, dw, dh, angle, flip_x != 0, flip_y != 0) {
        Ok(()) => 0,
        Err(e) => fail(e),
    }
}

#[no_mangle]
pub extern "C" fn crop_rotate(
    src: u32,
    sw: u32,
    sh: u32,
    dst: u32,
    x: i32,
    y: i32,
    cw: u32,
    ch: u32,
    angle: f32,
) -> i32 {
    let (sw, sh) = match pixels::check_dims(sw, sh) {
        Ok(v) => v,
        Err(e) => return fail(e),
    };
    let (cw, ch) = match pixels::check_dims(cw, ch) {
        Ok(v) => v,
        Err(e) => return fail(e),
    };
    let s = unsafe { in_slice(src, sw * sh * 4) };
    let d = unsafe { in_slice_mut(dst, cw * ch * 4) };
    match pixels::crop_rotate_impl(s, sw, sh, d, x, y, cw, ch, angle) {
        Ok(()) => 0,
        Err(e) => fail(e),
    }
}

#[no_mangle]
pub extern "C" fn crop_trim(
    src: u32,
    sw: u32,
    sh: u32,
    dst: u32,
    dst_cap: u32,
    angle: f32,
    out_dims: u32,
) -> i32 {
    let (sw, sh) = match pixels::check_dims(sw, sh) {
        Ok(v) => v,
        Err(e) => return fail(e),
    };
    let s = unsafe { in_slice(src, sw * sh * 4) };
    let cap = dst_cap as usize;
    let d = unsafe { in_slice_mut(dst, cap.min(sw * sh * 4)) };
    let out = unsafe { in_slice_mut(out_dims, 8) };
    match pixels::crop_trim_impl(s, sw, sh, d, angle) {
        Ok(Some((w, h))) => {
            out[0..4].copy_from_slice(&(w as u32).to_le_bytes());
            out[4..8].copy_from_slice(&(h as u32).to_le_bytes());
            1
        }
        Ok(None) => fail("自动裁剪后没有剩余内容"),
        Err(e) => fail(e),
    }
}

#[no_mangle]
pub extern "C" fn canvas_place(
    src: u32,
    sw: u32,
    sh: u32,
    dst: u32,
    dw: u32,
    dh: u32,
    off_x: i32,
    off_y: i32,
    rgba: u32,
) -> i32 {
    let (sw, sh) = match pixels::check_dims(sw, sh) {
        Ok(v) => v,
        Err(e) => return fail(e),
    };
    let (dw, dh) = match pixels::check_dims(dw, dh) {
        Ok(v) => v,
        Err(e) => return fail(e),
    };
    let s = unsafe { in_slice(src, sw * sh * 4) };
    let d = unsafe { in_slice_mut(dst, dw * dh * 4) };
    pixels::canvas_place_impl(s, sw, sh, d, dw, dh, off_x, off_y, rgba);
    0
}

#[no_mangle]
pub extern "C" fn fill_solid(dst: u32, w: u32, h: u32, rgba: u32) -> i32 {
    let (w, h) = match pixels::check_dims(w, h) {
        Ok(v) => v,
        Err(e) => return fail(e),
    };
    let d = unsafe { in_slice_mut(dst, w * h * 4) };
    pixels::fill_solid_impl(d, rgba);
    0
}

#[no_mangle]
pub extern "C" fn fill_gradient(
    dst: u32,
    w: u32,
    h: u32,
    rgba1: u32,
    rgba2: u32,
    angle: f32,
) -> i32 {
    let (w, h) = match pixels::check_dims(w, h) {
        Ok(v) => v,
        Err(e) => return fail(e),
    };
    if !angle.is_finite() {
        return fail("渐变角度无效");
    }
    let d = unsafe { in_slice_mut(dst, w * h * 4) };
    pixels::fill_gradient_impl(d, w, h, rgba1, rgba2, angle);
    0
}

#[no_mangle]
pub extern "C" fn composite(
    dst: u32,
    dw: u32,
    dh: u32,
    src: u32,
    sw: u32,
    sh: u32,
    dx: i32,
    dy: i32,
    opacity: f32,
) -> i32 {
    let (dw, dh) = match pixels::check_dims(dw, dh) {
        Ok(v) => v,
        Err(e) => return fail(e),
    };
    let (sw, sh) = match pixels::check_dims(sw, sh) {
        Ok(v) => v,
        Err(e) => return fail(e),
    };
    let d = unsafe { in_slice_mut(dst, dw * dh * 4) };
    let s = unsafe { in_slice(src, sw * sh * 4) };
    pixels::composite_impl(d, dw, dh, s, sw, sh, dx, dy, opacity);
    0
}

#[no_mangle]
pub extern "C" fn flatten_alpha(src: u32, w: u32, h: u32, dst: u32, rgba: u32) -> i32 {
    let (w, h) = match pixels::check_dims(w, h) {
        Ok(v) => v,
        Err(e) => return fail(e),
    };
    let s = unsafe { in_slice(src, w * h * 4) };
    let d = unsafe { in_slice_mut(dst, w * h * 4) };
    pixels::flatten_alpha_impl(s, d, w, h, rgba);
    0
}

#[no_mangle]
pub extern "C" fn blur_rgba(src: u32, w: u32, h: u32, dst: u32, sigma: f32) -> i32 {
    let (w, h) = match pixels::check_dims(w, h) {
        Ok(v) => v,
        Err(e) => return fail(e),
    };
    if !(sigma >= 0.0) || sigma > 512.0 {
        return fail("模糊半径无效（0..512 像素）");
    }
    let s = unsafe { in_slice(src, w * h * 4) };
    let d = unsafe { in_slice_mut(dst, w * h * 4) };
    pixels::blur_rgba_impl(s, w, h, d, sigma);
    0
}

#[no_mangle]
pub extern "C" fn chroma_key(
    rgba: u32,
    w: u32,
    h: u32,
    mask: u32,
    cr: u32,
    cg: u32,
    cb: u32,
    tolerance: f32,
    spill: f32,
) -> i32 {
    let (w, h) = match pixels::check_dims(w, h) {
        Ok(v) => v,
        Err(e) => return fail(e),
    };
    let px = unsafe { in_slice_mut(rgba, w * h * 4) };
    let m = unsafe { in_slice_mut(mask, w * h) };
    match mask::chroma_key_impl(px, w, h, m, [cr as u8, cg as u8, cb as u8], tolerance, spill) {
        Ok(()) => 0,
        Err(e) => fail(e),
    }
}

#[no_mangle]
pub extern "C" fn mul_alpha(rgba: u32, w: u32, h: u32, mask: u32) -> i32 {
    let (w, h) = match pixels::check_dims(w, h) {
        Ok(v) => v,
        Err(e) => return fail(e),
    };
    let px = unsafe { in_slice_mut(rgba, w * h * 4) };
    let m = unsafe { in_slice(mask, w * h) };
    pixels::mul_alpha_impl(px, m);
    0
}

// ---------------------------------------------------------------------------
// 蒙版
// ---------------------------------------------------------------------------

#[no_mangle]
pub extern "C" fn mask_stroke(
    mask: u32,
    w: u32,
    h: u32,
    add: u32,
    radius: f32,
    pts: u32,
    n: u32,
) -> i32 {
    let (w, h) = match pixels::check_dims(w, h) {
        Ok(v) => v,
        Err(e) => return fail(e),
    };
    let m = unsafe { in_slice_mut(mask, w * h) };
    let p = unsafe { in_slice(pts, n as usize * 8) };
    let mut points = Vec::with_capacity(n as usize);
    for i in 0..n as usize {
        let x = f32::from_le_bytes([p[i * 8], p[i * 8 + 1], p[i * 8 + 2], p[i * 8 + 3]]);
        let y = f32::from_le_bytes([p[i * 8 + 4], p[i * 8 + 5], p[i * 8 + 6], p[i * 8 + 7]]);
        points.push((x, y));
    }
    match mask::stroke_impl(m, w, h, add != 0, radius, &points) {
        Ok(()) => 0,
        Err(e) => fail(e),
    }
}

#[no_mangle]
pub extern "C" fn mask_expand(mask: u32, w: u32, h: u32, expand: f32) -> i32 {
    let (w, h) = match pixels::check_dims(w, h) {
        Ok(v) => v,
        Err(e) => return fail(e),
    };
    if !expand.is_finite() || expand.abs() > 1024.0 {
        return fail("蒙版收扩半径无效（-1024..1024 像素）");
    }
    let m = unsafe { in_slice_mut(mask, w * h) };
    mask::expand_impl(m, w, h, expand);
    0
}

#[no_mangle]
pub extern "C" fn mask_smooth(mask: u32, w: u32, h: u32, radius: f32) -> i32 {
    let (w, h) = match pixels::check_dims(w, h) {
        Ok(v) => v,
        Err(e) => return fail(e),
    };
    if !(radius >= 0.0) || radius > 512.0 {
        return fail("蒙版平滑半径无效（0..512 像素）");
    }
    let m = unsafe { in_slice_mut(mask, w * h) };
    mask::smooth_impl(m, w, h, radius);
    0
}

#[no_mangle]
pub extern "C" fn mask_feather(mask: u32, w: u32, h: u32, radius: f32) -> i32 {
    let (w, h) = match pixels::check_dims(w, h) {
        Ok(v) => v,
        Err(e) => return fail(e),
    };
    if !(radius >= 0.0) || radius > 512.0 {
        return fail("蒙版羽化半径无效（0..512 像素）");
    }
    let m = unsafe { in_slice_mut(mask, w * h) };
    mask::feather_impl(m, w, h, radius);
    0
}

#[no_mangle]
pub extern "C" fn mask_invert(mask: u32, w: u32, h: u32) -> i32 {
    let (w, h) = match pixels::check_dims(w, h) {
        Ok(v) => v,
        Err(e) => return fail(e),
    };
    let m = unsafe { in_slice_mut(mask, w * h) };
    for v in m.iter_mut() {
        *v = 255 - *v;
    }
    0
}

/// mode 0：自动（存在透明像素取 alpha，否则取亮度）；1：强制 alpha；2：强制亮度。
#[no_mangle]
pub extern "C" fn mask_from_rgba(src: u32, w: u32, h: u32, mode: u32) -> i32 {
    let (w, h) = match pixels::check_dims(w, h) {
        Ok(v) => v,
        Err(e) => return fail(e),
    };
    let s = unsafe { in_slice(src, w * h * 4) };
    ok_out(mask::mask_from_rgba_impl(s, w, h, mode))
}

#[no_mangle]
pub extern "C" fn mask_extract_alpha(rgba: u32, w: u32, h: u32) -> i32 {
    let (w, h) = match pixels::check_dims(w, h) {
        Ok(v) => v,
        Err(e) => return fail(e),
    };
    let s = unsafe { in_slice(rgba, w * h * 4) };
    let mut out = vec![0u8; w * h];
    for i in 0..w * h {
        out[i] = s[i * 4 + 3];
    }
    ok_out(out)
}

#[no_mangle]
pub extern "C" fn mask_png_encode(mask: u32, w: u32, h: u32, compression: u32) -> i32 {
    let (w, h) = match pixels::check_dims(w, h) {
        Ok(v) => v,
        Err(e) => return fail(e),
    };
    let m = unsafe { in_slice(mask, w * h) };
    match mask::encode_gray_png(m, w, h, compression.min(9) as u8) {
        Ok(v) => ok_out(v),
        Err(e) => fail(e),
    }
}

// ---------------------------------------------------------------------------
// 文字排版与水印合成
// ---------------------------------------------------------------------------

#[no_mangle]
pub extern "C" fn text_render(
    font: u32,
    font_len: u32,
    text: u32,
    text_len: u32,
    size: f32,
    bold: u32,
    italic: u32,
    rgba: u32,
    out_dims: u32,
) -> i32 {
    let f = unsafe { in_slice(font, font_len as usize) };
    let t = unsafe { in_slice(text, text_len as usize) };
    match text::render_text(f, t, size, bold != 0, italic != 0, pixels::unpack_rgba(rgba)) {
        Ok((sw, sh, buf)) => {
            let out = unsafe { in_slice_mut(out_dims, 8) };
            out[0..4].copy_from_slice(&(sw as u32).to_le_bytes());
            out[4..8].copy_from_slice(&(sh as u32).to_le_bytes());
            ok_out(buf)
        }
        Err(e) => fail(e),
    }
}

/// 注册字体（拷贝进 WASM 并解析，内容精确去重，LRU 有上限）；返回 font_id（>=1），<0 为错误消息。
#[no_mangle]
pub extern "C" fn font_register(src: u32, len: u32) -> i32 {
    let s = unsafe { in_slice(src, len as usize) };
    match cache::register_font(s) {
        Ok(id) => id as i32,
        Err(e) => fail(e),
    }
}

/// 使用已注册字体渲染文字（带字体解析与 alpha 精灵缓存）；输出 RGBA 精灵到 OUT，尺寸写入 out_dims。
#[no_mangle]
pub extern "C" fn text_render_cached(
    font_id: u32,
    text: u32,
    text_len: u32,
    size: f32,
    bold: u32,
    italic: u32,
    rgba: u32,
    out_dims: u32,
) -> i32 {
    let t = unsafe { in_slice(text, text_len as usize) };
    match cache::render_cached(font_id, t, size, bold != 0, italic != 0, pixels::unpack_rgba(rgba)) {
        Ok((sw, sh, buf)) => {
            let out = unsafe { in_slice_mut(out_dims, 8) };
            out[0..4].copy_from_slice(&(sw as u32).to_le_bytes());
            out[4..8].copy_from_slice(&(sh as u32).to_le_bytes());
            ok_out(buf)
        }
        Err(e) => fail(e),
    }
}

#[no_mangle]
pub extern "C" fn watermark_apply(
    dst: u32,
    dw: u32,
    dh: u32,
    sprite: u32,
    sw: u32,
    sh: u32,
    mode: u32,
    x: f32,
    y: f32,
    gap_x: f32,
    gap_y: f32,
    angle: f32,
    scale: f32,
    opacity: f32,
    fullscreen_text: u32,
) -> i32 {
    let (dw, dh) = match pixels::check_dims(dw, dh) {
        Ok(v) => v,
        Err(e) => return fail(e),
    };
    let (sw, sh) = match pixels::check_dims(sw, sh) {
        Ok(v) => v,
        Err(e) => return fail(e),
    };
    let d = unsafe { in_slice_mut(dst, dw * dh * 4) };
    let s = unsafe { in_slice(sprite, sw * sh * 4) };
    match text::watermark_apply_impl(
        d,
        dw,
        dh,
        s,
        sw,
        sh,
        mode,
        x,
        y,
        gap_x,
        gap_y,
        angle,
        scale,
        opacity,
        fullscreen_text,
    ) {
        Ok(()) => 0,
        Err(e) => fail(e),
    }
}

// ---------------------------------------------------------------------------
// BMP
// ---------------------------------------------------------------------------

#[no_mangle]
pub extern "C" fn bmp_decode(
    src: u32,
    len: u32,
    dst: u32,
    dst_cap: u32,
    out_dims: u32,
    out_dpi: u32,
) -> i32 {
    let s = unsafe { in_slice(src, len as usize) };
    match bmp::decode(s, dst_cap as usize) {
        Ok(bmp::DecodeResult::Needed(n)) => n as i32,
        Ok(bmp::DecodeResult::Decoded { w, h, dpi, pixels }) => {
            let need = pixels.len();
            if dst == 0 || (dst_cap as usize) < need {
                return need as i32;
            }
            let d = unsafe { in_slice_mut(dst, need) };
            d.copy_from_slice(&pixels);
            let dims = unsafe { in_slice_mut(out_dims, 8) };
            dims[0..4].copy_from_slice(&(w as u32).to_le_bytes());
            dims[4..8].copy_from_slice(&(h as u32).to_le_bytes());
            let dp = unsafe { in_slice_mut(out_dpi, 4) };
            dp.copy_from_slice(&dpi.to_le_bytes());
            0
        }
        Err(e) => fail(e),
    }
}

#[no_mangle]
pub extern "C" fn bmp_encode(
    src: u32,
    w: u32,
    h: u32,
    dst: u32,
    dst_cap: u32,
    dpi: f32,
) -> i32 {
    let (w, h) = match pixels::check_dims(w, h) {
        Ok(v) => v,
        Err(e) => return fail(e),
    };
    let s = unsafe { in_slice(src, w * h * 4) };
    match bmp::encode(s, w, h, dpi) {
        Ok(bytes) => {
            let need = bytes.len();
            if dst == 0 || (dst_cap as usize) < need {
                return need as i32;
            }
            let d = unsafe { in_slice_mut(dst, need) };
            d.copy_from_slice(&bytes);
            0
        }
        Err(e) => fail(e),
    }
}

// ---------------------------------------------------------------------------
// EXIF / ICC / 容器元数据
// ---------------------------------------------------------------------------

#[no_mangle]
pub extern "C" fn meta_extract(container: u32, len: u32, fmt: u32) -> i32 {
    let data = unsafe { in_slice(container, len as usize) };
    match exif::meta_extract(data, fmt) {
        Ok(v) => ok_out(v),
        Err(e) => fail(e),
    }
}

#[no_mangle]
pub extern "C" fn exif_read(tiff: u32, tiff_len: u32) -> i32 {
    let data = unsafe { in_slice(tiff, tiff_len as usize) };
    match exif::read_meta(data) {
        Ok(v) => ok_out(v),
        Err(e) => fail(e),
    }
}

#[no_mangle]
pub extern "C" fn exif_apply(
    tiff: u32,
    tiff_len: u32,
    kv: u32,
    kv_len: u32,
    remove: u32,
    remove_len: u32,
    privacy: u32,
) -> i32 {
    let t = unsafe { in_slice(tiff, tiff_len as usize) };
    let k = unsafe { in_slice(kv, kv_len as usize) };
    let r = unsafe { in_slice(remove, remove_len as usize) };
    match exif::apply_impl(t, k, r, privacy != 0) {
        Ok(v) => ok_out(v),
        Err(e) => fail(&e),
    }
}

#[no_mangle]
pub extern "C" fn exif_finalize(
    tiff: u32,
    tiff_len: u32,
    meta_kv: u32,
    meta_len: u32,
    dpi: f32,
    img_w: u32,
    img_h: u32,
) -> i32 {
    let t = unsafe { in_slice(tiff, tiff_len as usize) };
    let m = unsafe { in_slice(meta_kv, meta_len as usize) };
    match exif::finalize_impl(t, m, dpi, img_w, img_h) {
        Ok(v) => ok_out(v),
        Err(e) => fail(&e),
    }
}

#[no_mangle]
pub extern "C" fn exif_fields() -> i32 {
    ok_out(exif::fields_text().into_bytes())
}

#[no_mangle]
pub extern "C" fn exif_embed(
    container: u32,
    len: u32,
    fmt: u32,
    tiff: u32,
    tiff_len: u32,
    icc: u32,
    icc_len: u32,
    dpi: f32,
) -> i32 {
    let c = unsafe { in_slice(container, len as usize) };
    let t = unsafe { in_slice(tiff, tiff_len as usize) };
    let i = unsafe { in_slice(icc, icc_len as usize) };
    match exif::embed(c, fmt, t, i, dpi) {
        Ok(v) => ok_out(v),
        Err(e) => fail(e),
    }
}

// ---------------------------------------------------------------------------
// PNG IDAT 重压（压缩等级 0..9，WASM 内 miniz_oxide 实现）
// ---------------------------------------------------------------------------

/// 返回结果缓冲指针（>=0；wasm 内存，需 png_free 释放），out_len_cap 写入 [len u32][cap u32]；
/// <0 时 OUT 为 UTF-8 中文错误消息。
#[no_mangle]
pub extern "C" fn png_recompress(src: u32, src_len: u32, level: u32, out_len_cap: u32) -> i32 {
    let s = unsafe { in_slice(src, src_len as usize) };
    match png::recompress(s, level.min(9) as u8) {
        Ok(mut v) => {
            let len = v.len();
            let cap = v.capacity();
            let ptr = v.as_mut_ptr();
            std::mem::forget(v);
            let oc = unsafe { in_slice_mut(out_len_cap, 8) };
            oc[0..4].copy_from_slice(&(len as u32).to_le_bytes());
            oc[4..8].copy_from_slice(&(cap as u32).to_le_bytes());
            ptr as i32
        }
        Err(e) => fail(e),
    }
}

#[no_mangle]
pub extern "C" fn png_free(ptr: u32, len: u32, cap: u32) {
    if ptr == 0 {
        return;
    }
    unsafe {
        drop(Vec::from_raw_parts(ptr as *mut u8, len as usize, cap as usize));
    }
}
