//! 有上限、可正确失效的水印排版缓存（字体解析结果 + 文字 alpha 精灵）。
//!
//! 失效规则（精确匹配，无哈希碰撞）：
//! - 字体按内容精确去重（全部字节比较）；注册新字体得到单调递增且不复用的 font_id；
//! - 精灵缓存键 = (font_id, 完整文本字节, 字号 f32 位模式, bold, italic)，不含颜色/角度/透明度/位置/间距；
//!   颜色在命中后重新着色（alpha 掩码与颜色无关）；其余参数只影响合成阶段，不参与精灵本身；
//! - 字体 LRU 淘汰时同步清除其精灵缓存；font_id 不复用，历史键不会误命中。
//!
//! 内存上限：
//! - 字体：最多 3 个且总字节 ≤ 64MB（NotoSansSC 10.1MB + NotoSerifSC 14.2MB 可同时常驻）；
//! - 精灵：最多 16 条且 alpha 合计 ≤ 24MB；单个超限精灵不缓存（照常渲染返回）。

use ab_glyph::{Font, FontVec};
use crate::text;

const MAX_FONTS: usize = 3;
const MAX_FONT_BYTES: usize = 64 * 1024 * 1024;
const MAX_SPRITES: usize = 16;
const MAX_SPRITE_BYTES: usize = 24 * 1024 * 1024;

struct FontEntry {
    id: u32,
    font: FontVec,
    last_use: u64,
}

struct SpriteEntry {
    font_id: u32,
    text: Vec<u8>,
    size_bits: u32,
    bold: bool,
    italic: bool,
    w: usize,
    h: usize,
    alpha: Vec<u8>,
    last_use: u64,
}

static mut FONTS: Vec<FontEntry> = Vec::new();
static mut SPRITES: Vec<SpriteEntry> = Vec::new();
static mut NEXT_FONT_ID: u32 = 1;
static mut CLOCK: u64 = 0;

fn tick() -> u64 {
    unsafe {
        let c = &mut *std::ptr::addr_of_mut!(CLOCK);
        *c = c.wrapping_add(1);
        *c
    }
}

/// 精确字节比较（8 字节步进的展开循环，与 slice == 等价但避免逐字节 memcmp）。
#[inline]
fn bytes_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let n = a.len();
    let mut i = 0usize;
    const STEP: usize = 32;
    while i + STEP <= n {
        let x0 = u64::from_ne_bytes(a[i..i + 8].try_into().unwrap());
        let x1 = u64::from_ne_bytes(a[i + 8..i + 16].try_into().unwrap());
        let x2 = u64::from_ne_bytes(a[i + 16..i + 24].try_into().unwrap());
        let x3 = u64::from_ne_bytes(a[i + 24..i + 32].try_into().unwrap());
        let y0 = u64::from_ne_bytes(b[i..i + 8].try_into().unwrap());
        let y1 = u64::from_ne_bytes(b[i + 8..i + 16].try_into().unwrap());
        let y2 = u64::from_ne_bytes(b[i + 16..i + 24].try_into().unwrap());
        let y3 = u64::from_ne_bytes(b[i + 24..i + 32].try_into().unwrap());
        if (x0 ^ y0) | (x1 ^ y1) | (x2 ^ y2) | (x3 ^ y3) != 0 {
            return false;
        }
        i += STEP;
    }
    while i + 8 <= n {
        let x = u64::from_ne_bytes(a[i..i + 8].try_into().unwrap());
        let y = u64::from_ne_bytes(b[i..i + 8].try_into().unwrap());
        if x != y {
            return false;
        }
        i += 8;
    }
    while i < n {
        if a[i] != b[i] {
            return false;
        }
        i += 1;
    }
    true
}

pub fn register_font(bytes: &[u8]) -> Result<u32, &'static str> {
    if bytes.is_empty() {
        return Err("字体数据为空");
    }
    // 1) 内容精确去重（例如自定义字体每次以新 ArrayBuffer 传入时仍命中已有解析结果）
    unsafe {
        let fonts = &mut *std::ptr::addr_of_mut!(FONTS);
        if let Some(e) = fonts.iter_mut().find(|e| bytes_eq(e.font.font_data(), bytes)) {
            e.last_use = tick();
            return Ok(e.id);
        }
    }
    if bytes.len() > MAX_FONT_BYTES {
        return Err("字体文件过大（超过 64MB 上限）");
    }
    let font = FontVec::try_from_vec_and_index(bytes.to_vec(), 0)
        .map_err(|_| "字体数据无效或无法解析（需 TTF/OTF/TTC）")?;
    unsafe {
        let evicted = {
            let fonts = &mut *std::ptr::addr_of_mut!(FONTS);
            let mut evicted: Vec<u32> = Vec::new();
            loop {
                let total: usize = fonts.iter().map(|e| e.font.font_data().len()).sum();
                if fonts.len() < MAX_FONTS && total + bytes.len() <= MAX_FONT_BYTES {
                    break;
                }
                if fonts.is_empty() {
                    break;
                }
                let idx = fonts
                    .iter()
                    .enumerate()
                    .min_by_key(|(_, e)| e.last_use)
                    .map(|(i, _)| i)
                    .unwrap();
                evicted.push(fonts.remove(idx).id);
            }
            let id = {
                let n = &mut *std::ptr::addr_of_mut!(NEXT_FONT_ID);
                let v = *n;
                *n = v.wrapping_add(1).max(1);
                v
            };
            fonts.push(FontEntry {
                id,
                font,
                last_use: tick(),
            });
            (id, evicted)
        };
        let (id, evicted) = evicted;
        if !evicted.is_empty() {
            let sprites = &mut *std::ptr::addr_of_mut!(SPRITES);
            sprites.retain(|s| !evicted.contains(&s.font_id));
        }
        Ok(id)
    }
}

pub fn render_cached(
    font_id: u32,
    text_bytes: &[u8],
    size: f32,
    bold: bool,
    italic: bool,
    rgba: [u8; 4],
) -> Result<(usize, usize, Vec<u8>), &'static str> {
    // 校验顺序与 render_text 一致：字号 → 文本 → 字体
    if !(size.is_finite() && size > 0.0 && size <= 4096.0) {
        return Err("字号无效（需在 0..4096 像素之间）");
    }
    let t = std::str::from_utf8(text_bytes).map_err(|_| "文本不是有效的 UTF-8")?;
    if t.trim().is_empty() {
        return Err("文本内容为空");
    }
    let size_bits = size.to_bits();

    // 字体查找（touch LRU）；拿到裸指针后不再改动 FONTS，直到渲染完成。
    let font_ptr: *const FontVec = unsafe {
        let fonts = &mut *std::ptr::addr_of_mut!(FONTS);
        match fonts.iter_mut().find(|e| e.id == font_id) {
            Some(e) => {
                e.last_use = tick();
                &e.font as *const FontVec
            }
            None => return Err("字体缓存已失效，请重新注册字体"),
        }
    };

    // 精灵缓存命中：同一 (字体, 文本, 字号位模式, 粗体, 斜体) 直接复用 alpha，重新着色。
    unsafe {
        let sprites = &mut *std::ptr::addr_of_mut!(SPRITES);
        if let Some(pos) = sprites.iter().position(|s| {
            s.font_id == font_id
                && s.size_bits == size_bits
                && s.bold == bold
                && s.italic == italic
                && s.text == text_bytes
        }) {
            sprites[pos].last_use = tick();
            let s = &sprites[pos];
            return Ok((s.w, s.h, text::colorize(&s.alpha, rgba)));
        }
    }

    let font = unsafe { &*font_ptr };
    let (w, h, alpha) = text::render_alpha(font, text_bytes, size, bold, italic)?;
    let out = text::colorize(&alpha, rgba);
    if alpha.len() <= MAX_SPRITE_BYTES {
        unsafe {
            let sprites = &mut *std::ptr::addr_of_mut!(SPRITES);
            loop {
                let total: usize = sprites.iter().map(|s| s.alpha.len()).sum();
                if sprites.len() < MAX_SPRITES && total + alpha.len() <= MAX_SPRITE_BYTES {
                    break;
                }
                if sprites.is_empty() {
                    break;
                }
                let idx = sprites
                    .iter()
                    .enumerate()
                    .min_by_key(|(_, s)| s.last_use)
                    .map(|(i, _)| i)
                    .unwrap();
                sprites.remove(idx);
            }
            sprites.push(SpriteEntry {
                font_id,
                text: text_bytes.to_vec(),
                size_bits,
                bold,
                italic,
                w,
                h,
                alpha,
                last_use: tick(),
            });
        }
    }
    Ok((w, h, out))
}
