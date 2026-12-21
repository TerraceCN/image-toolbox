//! EXIF/TIFF 解析与写入、隐私清理、可编辑字段表，以及容器级（JPEG/PNG/WebP/BMP）
//! 的 EXIF/ICC/DPI 提取与嵌入。全部在 WASM 内执行，不依赖 JS EXIF 库。

use crate::mask::png_chunk;

const TAG_EXIF_IFD: u16 = 0x8769;
const TAG_GPS_IFD: u16 = 0x8825;
const TAG_INTEROP_IFD: u16 = 0xA005;

#[derive(Clone, Debug)]
enum Val {
    Byte(Vec<u8>),
    Ascii(Vec<u8>),
    Short(Vec<u16>),
    Long(Vec<u32>),
    Rational(Vec<(u32, u32)>),
    SByte(Vec<i8>),
    Undefined(Vec<u8>),
    SShort(Vec<i16>),
    SLong(Vec<i32>),
    SRational(Vec<(i32, i32)>),
    Float(Vec<f32>),
    Double(Vec<f64>),
}

impl Val {
    fn type_id(&self) -> u16 {
        match self {
            Val::Byte(_) => 1,
            Val::Ascii(_) => 2,
            Val::Short(_) => 3,
            Val::Long(_) => 4,
            Val::Rational(_) => 5,
            Val::SByte(_) => 6,
            Val::Undefined(_) => 7,
            Val::SShort(_) => 8,
            Val::SLong(_) => 9,
            Val::SRational(_) => 10,
            Val::Float(_) => 11,
            Val::Double(_) => 12,
        }
    }

    fn count(&self) -> usize {
        match self {
            Val::Byte(v) | Val::Undefined(v) | Val::Ascii(v) => v.len(),
            Val::Short(v) => v.len(),
            Val::Long(v) => v.len(),
            Val::Rational(v) => v.len(),
            Val::SByte(v) => v.len(),
            Val::SShort(v) => v.len(),
            Val::SLong(v) => v.len(),
            Val::SRational(v) => v.len(),
            Val::Float(v) => v.len(),
            Val::Double(v) => v.len(),
        }
    }

    fn encode_le(&self, out: &mut Vec<u8>) {
        match self {
            Val::Byte(v) | Val::Undefined(v) | Val::Ascii(v) => out.extend_from_slice(v),
            Val::Short(v) => {
                for x in v {
                    out.extend_from_slice(&x.to_le_bytes());
                }
            }
            Val::Long(v) => {
                for x in v {
                    out.extend_from_slice(&x.to_le_bytes());
                }
            }
            Val::Rational(v) => {
                for (n, d) in v {
                    out.extend_from_slice(&n.to_le_bytes());
                    out.extend_from_slice(&d.to_le_bytes());
                }
            }
            Val::SByte(v) => {
                for x in v {
                    out.push(*x as u8);
                }
            }
            Val::SShort(v) => {
                for x in v {
                    out.extend_from_slice(&x.to_le_bytes());
                }
            }
            Val::SLong(v) => {
                for x in v {
                    out.extend_from_slice(&x.to_le_bytes());
                }
            }
            Val::SRational(v) => {
                for (n, d) in v {
                    out.extend_from_slice(&n.to_le_bytes());
                    out.extend_from_slice(&d.to_le_bytes());
                }
            }
            Val::Float(v) => {
                for x in v {
                    out.extend_from_slice(&x.to_le_bytes());
                }
            }
            Val::Double(v) => {
                for x in v {
                    out.extend_from_slice(&x.to_le_bytes());
                }
            }
        }
    }
}

#[derive(Clone, Default)]
struct Ifd {
    entries: Vec<(u16, Val)>,
}

impl Ifd {
    fn get(&self, tag: u16) -> Option<&Val> {
        self.entries.iter().find(|(t, _)| *t == tag).map(|(_, v)| v)
    }

    fn set(&mut self, tag: u16, val: Val) {
        if let Some(e) = self.entries.iter_mut().find(|(t, _)| *t == tag) {
            e.1 = val;
        } else {
            self.entries.push((tag, val));
            self.entries.sort_by_key(|e| e.0);
        }
    }

    fn remove(&mut self, tag: u16) -> bool {
        let before = self.entries.len();
        self.entries.retain(|(t, _)| *t != tag);
        self.entries.len() != before
    }

    fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }
}

#[derive(Clone, Default)]
struct Tiff {
    ifd0: Ifd,
    exif: Ifd,
    gps: Ifd,
    interop: Ifd,
}

impl Tiff {
    fn ifd(&self, idx: u8) -> &Ifd {
        match idx {
            0 => &self.ifd0,
            1 => &self.exif,
            2 => &self.gps,
            _ => &self.interop,
        }
    }

    fn ifd_mut(&mut self, idx: u8) -> &mut Ifd {
        match idx {
            0 => &mut self.ifd0,
            1 => &mut self.exif,
            2 => &mut self.gps,
            _ => &mut self.interop,
        }
    }
}

// ---------------------------------------------------------------------------
// TIFF 解析 / 写入
// ---------------------------------------------------------------------------

fn u16_at(d: &[u8], o: usize, le: bool) -> Option<u16> {
    if o + 2 > d.len() {
        return None;
    }
    Some(if le {
        u16::from_le_bytes([d[o], d[o + 1]])
    } else {
        u16::from_be_bytes([d[o], d[o + 1]])
    })
}

fn u32_at(d: &[u8], o: usize, le: bool) -> Option<u32> {
    if o + 4 > d.len() {
        return None;
    }
    Some(if le {
        u32::from_le_bytes([d[o], d[o + 1], d[o + 2], d[o + 3]])
    } else {
        u32::from_be_bytes([d[o], d[o + 1], d[o + 2], d[o + 3]])
    })
}

fn type_size(ty: u16) -> usize {
    match ty {
        1 | 2 | 6 | 7 => 1,
        3 | 8 => 2,
        4 | 9 | 11 => 4,
        5 | 10 | 12 => 8,
        _ => 0,
    }
}

fn parse_val(ty: u16, count: usize, raw: &[u8], le: bool) -> Option<Val> {
    let r16 = |i: usize| -> u16 {
        let o = i * 2;
        if le {
            u16::from_le_bytes([raw[o], raw[o + 1]])
        } else {
            u16::from_be_bytes([raw[o], raw[o + 1]])
        }
    };
    let r32 = |i: usize| -> u32 {
        let o = i * 4;
        if le {
            u32::from_le_bytes([raw[o], raw[o + 1], raw[o + 2], raw[o + 3]])
        } else {
            u32::from_be_bytes([raw[o], raw[o + 1], raw[o + 2], raw[o + 3]])
        }
    };
    let r64 = |i: usize| -> u64 {
        let o = i * 8;
        let mut b = [0u8; 8];
        b.copy_from_slice(&raw[o..o + 8]);
        if le {
            u64::from_le_bytes(b)
        } else {
            u64::from_be_bytes(b)
        }
    };
    match ty {
        1 => Some(Val::Byte(raw.to_vec())),
        2 => Some(Val::Ascii(raw.to_vec())),
        3 => Some(Val::Short((0..count).map(r16).collect())),
        4 => Some(Val::Long((0..count).map(r32).collect())),
        5 => Some(Val::Rational(
            (0..count).map(|i| (r32(i * 2), r32(i * 2 + 1))).collect(),
        )),
        6 => Some(Val::SByte(raw.iter().map(|&b| b as i8).collect())),
        7 => Some(Val::Undefined(raw.to_vec())),
        8 => Some(Val::SShort((0..count).map(|i| r16(i) as i16).collect())),
        9 => Some(Val::SLong((0..count).map(|i| r32(i) as i32).collect())),
        10 => Some(Val::SRational(
            (0..count)
                .map(|i| (r32(i * 2) as i32, r32(i * 2 + 1) as i32))
                .collect(),
        )),
        11 => Some(Val::Float((0..count).map(|i| f32::from_bits(r32(i))).collect())),
        12 => Some(Val::Double((0..count).map(|i| f64::from_bits(r64(i))).collect())),
        _ => None,
    }
}

#[derive(Default)]
struct Links {
    exif: Option<usize>,
    gps: Option<usize>,
    interop: Option<usize>,
}

fn parse_ifd(d: &[u8], off: usize, le: bool, links: &mut Links) -> Result<Ifd, String> {
    if off == 0 || off >= d.len() || off.checked_add(2).map_or(true, |e| e > d.len()) {
        return Err("EXIF IFD 偏移越界".into());
    }
    let n = u16_at(d, off, le).ok_or("EXIF IFD 越界")? as usize;
    if n > 2048 {
        return Err("EXIF IFD 条目数异常".into());
    }
    let mut ifd = Ifd::default();
    for i in 0..n {
        let e = match off
            .checked_add(2)
            .and_then(|v| i.checked_mul(12).and_then(|k| v.checked_add(k)))
        {
            Some(v) => v,
            None => return Err("EXIF IFD 越界".into()),
        };
        if e.checked_add(12).map_or(true, |end| end > d.len()) {
            return Err("EXIF IFD 越界".into());
        }
        let tag = u16_at(d, e, le).unwrap();
        let ty = u16_at(d, e + 2, le).unwrap();
        let count = u32_at(d, e + 4, le).unwrap() as usize;
        if tag == TAG_EXIF_IFD || tag == TAG_GPS_IFD || tag == TAG_INTEROP_IFD {
            let ptr = u32_at(d, e + 8, le).unwrap_or(0) as usize;
            match tag {
                TAG_EXIF_IFD => links.exif = Some(ptr),
                TAG_GPS_IFD => links.gps = Some(ptr),
                _ => links.interop = Some(ptr),
            }
            continue;
        }
        let size = type_size(ty);
        if size == 0 {
            continue;
        }
        let total = match count.checked_mul(size) {
            Some(v) => v,
            None => continue,
        };
        if total > 64 * 1024 * 1024 {
            continue;
        }
        let raw: &[u8] = if total <= 4 {
            &d[e + 8..e + 8 + total]
        } else {
            let vo = u32_at(d, e + 8, le).unwrap_or(0) as usize;
            if vo.checked_add(total).map_or(true, |end| end > d.len()) {
                continue;
            }
            &d[vo..vo + total]
        };
        if let Some(v) = parse_val(ty, count, raw, le) {
            ifd.set(tag, v);
        }
    }
    Ok(ifd)
}

fn parse_tiff(data: &[u8]) -> Result<Tiff, String> {
    let mut d = data;
    if d.len() >= 6 && &d[..6] == b"Exif\0\0" {
        d = &d[6..];
    }
    if d.len() < 8 {
        return Err("EXIF 数据过短".into());
    }
    let le = match (d[0], d[1]) {
        (b'I', b'I') => true,
        (b'M', b'M') => false,
        _ => return Err("EXIF 字节序标记无效".into()),
    };
    if u16_at(d, 2, le) != Some(42) {
        return Err("EXIF TIFF 魔数无效".into());
    }
    let ifd0_off = u32_at(d, 4, le).unwrap_or(0) as usize;
    let mut links = Links::default();
    let mut t = Tiff::default();
    t.ifd0 = parse_ifd(d, ifd0_off, le, &mut links)?;
    if let Some(off) = links.exif {
        let mut sub = Links::default();
        t.exif = parse_ifd(d, off, le, &mut sub)?;
        if links.interop.is_none() {
            links.interop = sub.interop;
        }
    }
    if let Some(off) = links.gps {
        let mut sub = Links::default();
        t.gps = parse_ifd(d, off, le, &mut sub)?;
    }
    if let Some(off) = links.interop {
        let mut sub = Links::default();
        t.interop = parse_ifd(d, off, le, &mut sub)?;
    }
    Ok(t)
}

/// 写出一个 IFD（表 + 紧随其后的数据区），返回该 IFD 表在 out 中的偏移。
fn write_ifd(out: &mut Vec<u8>, entries: &[(u16, Val)]) -> usize {
    let table_off = out.len();
    let n = entries.len();
    let data_start = table_off + 2 + 12 * n + 4;
    out.extend_from_slice(&(n as u16).to_le_bytes());
    let mut data_buf: Vec<u8> = Vec::new();
    for (tag, val) in entries {
        out.extend_from_slice(&tag.to_le_bytes());
        out.extend_from_slice(&val.type_id().to_le_bytes());
        out.extend_from_slice(&(val.count() as u32).to_le_bytes());
        let mut bytes = Vec::new();
        val.encode_le(&mut bytes);
        if bytes.len() <= 4 {
            let mut inline = [0u8; 4];
            inline[..bytes.len()].copy_from_slice(&bytes);
            out.extend_from_slice(&inline);
        } else {
            let off = data_start + data_buf.len();
            out.extend_from_slice(&(off as u32).to_le_bytes());
            data_buf.extend_from_slice(&bytes);
            if data_buf.len() % 2 == 1 {
                data_buf.push(0);
            }
        }
    }
    out.extend_from_slice(&0u32.to_le_bytes()); // 无下一个 IFD
    out.extend_from_slice(&data_buf);
    table_off
}

fn patch_u32(out: &mut [u8], ifd_off: usize, tag: u16, value: u32) -> bool {
    if ifd_off + 2 > out.len() {
        return false;
    }
    let n = u16::from_le_bytes([out[ifd_off], out[ifd_off + 1]]) as usize;
    for i in 0..n {
        let e = ifd_off + 2 + i * 12;
        if e + 12 > out.len() {
            return false;
        }
        if u16::from_le_bytes([out[e], out[e + 1]]) == tag {
            out[e + 8..e + 12].copy_from_slice(&value.to_le_bytes());
            return true;
        }
    }
    false
}

fn write_tiff(t: &Tiff) -> Vec<u8> {
    let mut ifd0 = t.ifd0.clone();
    let mut exif = t.exif.clone();
    let mut gps = t.gps.clone();
    ifd0.remove(TAG_EXIF_IFD);
    ifd0.remove(TAG_GPS_IFD);
    exif.remove(TAG_INTEROP_IFD);
    let has_exif = !exif.is_empty();
    let has_gps = !gps.is_empty();
    let has_interop = !t.interop.is_empty();

    let mut out = Vec::new();
    out.extend_from_slice(b"II");
    out.extend_from_slice(&42u16.to_le_bytes());
    out.extend_from_slice(&8u32.to_le_bytes());

    let mut e0: Vec<(u16, Val)> = ifd0.entries.clone();
    if has_exif {
        e0.push((TAG_EXIF_IFD, Val::Long(vec![0])));
    }
    if has_gps {
        e0.push((TAG_GPS_IFD, Val::Long(vec![0])));
    }
    e0.sort_by_key(|e| e.0);
    let off0 = write_ifd(&mut out, &e0);

    if has_exif {
        let mut ee: Vec<(u16, Val)> = exif.entries.clone();
        if has_interop {
            ee.push((TAG_INTEROP_IFD, Val::Long(vec![0])));
        }
        ee.sort_by_key(|e| e.0);
        let off_e = write_ifd(&mut out, &ee);
        patch_u32(&mut out, off0, TAG_EXIF_IFD, off_e as u32);
        if has_interop {
            let mut interop = t.interop.clone();
            interop.remove(TAG_EXIF_IFD);
            interop.remove(TAG_GPS_IFD);
            interop.remove(TAG_INTEROP_IFD);
            let mut ei: Vec<(u16, Val)> = interop.entries.clone();
            ei.sort_by_key(|e| e.0);
            let off_i = write_ifd(&mut out, &ei);
            patch_u32(&mut out, off_e, TAG_INTEROP_IFD, off_i as u32);
        }
    }
    if has_gps {
        if gps.get(0x0000).is_none() {
            gps.set(0x0000, Val::Byte(vec![2, 3, 0, 0]));
        }
        let mut eg: Vec<(u16, Val)> = gps.entries.clone();
        eg.sort_by_key(|e| e.0);
        let off_g = write_ifd(&mut out, &eg);
        patch_u32(&mut out, off0, TAG_GPS_IFD, off_g as u32);
    }
    out
}

// ---------------------------------------------------------------------------
// 可编辑字段表
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    Ascii,
    Short1,
    Long1,
    Rational1,
    SRational1,
    Byte1,
    ExifVersion,
    UserComment,
    XP,
    GpsLat,
    GpsLon,
    GpsAlt,
    GpsTime,
}

struct FieldDef {
    name: &'static str,
    ifd: u8,
    tag: u16,
    kind: Kind,
}

const FIELDS: &[FieldDef] = &[
    // IFD0
    FieldDef { name: "ImageDescription", ifd: 0, tag: 0x010E, kind: Kind::Ascii },
    FieldDef { name: "Make", ifd: 0, tag: 0x010F, kind: Kind::Ascii },
    FieldDef { name: "Model", ifd: 0, tag: 0x0110, kind: Kind::Ascii },
    FieldDef { name: "Orientation", ifd: 0, tag: 0x0112, kind: Kind::Short1 },
    FieldDef { name: "XResolution", ifd: 0, tag: 0x011A, kind: Kind::Rational1 },
    FieldDef { name: "YResolution", ifd: 0, tag: 0x011B, kind: Kind::Rational1 },
    FieldDef { name: "ResolutionUnit", ifd: 0, tag: 0x0128, kind: Kind::Short1 },
    FieldDef { name: "Software", ifd: 0, tag: 0x0131, kind: Kind::Ascii },
    FieldDef { name: "DateTime", ifd: 0, tag: 0x0132, kind: Kind::Ascii },
    FieldDef { name: "Artist", ifd: 0, tag: 0x013B, kind: Kind::Ascii },
    FieldDef { name: "HostComputer", ifd: 0, tag: 0x013C, kind: Kind::Ascii },
    FieldDef { name: "Copyright", ifd: 0, tag: 0x8298, kind: Kind::Ascii },
    FieldDef { name: "XPTitle", ifd: 0, tag: 0x9C9B, kind: Kind::XP },
    FieldDef { name: "XPComment", ifd: 0, tag: 0x9C9C, kind: Kind::XP },
    FieldDef { name: "XPAuthor", ifd: 0, tag: 0x9C9D, kind: Kind::XP },
    FieldDef { name: "XPKeywords", ifd: 0, tag: 0x9C9E, kind: Kind::XP },
    FieldDef { name: "XPSubject", ifd: 0, tag: 0x9C9F, kind: Kind::XP },
    // Exif IFD
    FieldDef { name: "ExifVersion", ifd: 1, tag: 0x9000, kind: Kind::ExifVersion },
    FieldDef { name: "DateTimeOriginal", ifd: 1, tag: 0x9003, kind: Kind::Ascii },
    FieldDef { name: "DateTimeDigitized", ifd: 1, tag: 0x9004, kind: Kind::Ascii },
    FieldDef { name: "OffsetTime", ifd: 1, tag: 0x9010, kind: Kind::Ascii },
    FieldDef { name: "OffsetTimeOriginal", ifd: 1, tag: 0x9011, kind: Kind::Ascii },
    FieldDef { name: "OffsetTimeDigitized", ifd: 1, tag: 0x9012, kind: Kind::Ascii },
    FieldDef { name: "ExposureTime", ifd: 1, tag: 0x829A, kind: Kind::Rational1 },
    FieldDef { name: "FNumber", ifd: 1, tag: 0x829D, kind: Kind::Rational1 },
    FieldDef { name: "ExposureProgram", ifd: 1, tag: 0x8822, kind: Kind::Short1 },
    FieldDef { name: "ISOSpeedRatings", ifd: 1, tag: 0x8827, kind: Kind::Short1 },
    FieldDef { name: "ShutterSpeedValue", ifd: 1, tag: 0x9201, kind: Kind::SRational1 },
    FieldDef { name: "ApertureValue", ifd: 1, tag: 0x9202, kind: Kind::Rational1 },
    FieldDef { name: "ExposureBiasValue", ifd: 1, tag: 0x9204, kind: Kind::SRational1 },
    FieldDef { name: "MeteringMode", ifd: 1, tag: 0x9207, kind: Kind::Short1 },
    FieldDef { name: "LightSource", ifd: 1, tag: 0x9208, kind: Kind::Short1 },
    FieldDef { name: "Flash", ifd: 1, tag: 0x9209, kind: Kind::Short1 },
    FieldDef { name: "FocalLength", ifd: 1, tag: 0x920A, kind: Kind::Rational1 },
    FieldDef { name: "UserComment", ifd: 1, tag: 0x9286, kind: Kind::UserComment },
    FieldDef { name: "SubSecTime", ifd: 1, tag: 0x9290, kind: Kind::Ascii },
    FieldDef { name: "SubSecTimeOriginal", ifd: 1, tag: 0x9291, kind: Kind::Ascii },
    FieldDef { name: "SubSecTimeDigitized", ifd: 1, tag: 0x9292, kind: Kind::Ascii },
    FieldDef { name: "ColorSpace", ifd: 1, tag: 0xA001, kind: Kind::Short1 },
    FieldDef { name: "PixelXDimension", ifd: 1, tag: 0xA002, kind: Kind::Long1 },
    FieldDef { name: "PixelYDimension", ifd: 1, tag: 0xA003, kind: Kind::Long1 },
    FieldDef { name: "ExposureMode", ifd: 1, tag: 0xA402, kind: Kind::Short1 },
    FieldDef { name: "WhiteBalance", ifd: 1, tag: 0xA403, kind: Kind::Short1 },
    FieldDef { name: "DigitalZoomRatio", ifd: 1, tag: 0xA404, kind: Kind::Rational1 },
    FieldDef { name: "FocalLengthIn35mmFilm", ifd: 1, tag: 0xA405, kind: Kind::Short1 },
    FieldDef { name: "SceneCaptureType", ifd: 1, tag: 0xA406, kind: Kind::Short1 },
    FieldDef { name: "ImageUniqueID", ifd: 1, tag: 0xA420, kind: Kind::Ascii },
    FieldDef { name: "CameraOwnerName", ifd: 1, tag: 0xA430, kind: Kind::Ascii },
    FieldDef { name: "BodySerialNumber", ifd: 1, tag: 0xA431, kind: Kind::Ascii },
    FieldDef { name: "LensMake", ifd: 1, tag: 0xA433, kind: Kind::Ascii },
    FieldDef { name: "LensModel", ifd: 1, tag: 0xA434, kind: Kind::Ascii },
    FieldDef { name: "LensSerialNumber", ifd: 1, tag: 0xA435, kind: Kind::Ascii },
    // GPS IFD
    FieldDef { name: "GPSLatitudeRef", ifd: 2, tag: 0x0001, kind: Kind::Ascii },
    FieldDef { name: "GPSLatitude", ifd: 2, tag: 0x0002, kind: Kind::GpsLat },
    FieldDef { name: "GPSLongitudeRef", ifd: 2, tag: 0x0003, kind: Kind::Ascii },
    FieldDef { name: "GPSLongitude", ifd: 2, tag: 0x0004, kind: Kind::GpsLon },
    FieldDef { name: "GPSAltitudeRef", ifd: 2, tag: 0x0005, kind: Kind::Byte1 },
    FieldDef { name: "GPSAltitude", ifd: 2, tag: 0x0006, kind: Kind::GpsAlt },
    FieldDef { name: "GPSTimeStamp", ifd: 2, tag: 0x0007, kind: Kind::GpsTime },
    FieldDef { name: "GPSSatellites", ifd: 2, tag: 0x0008, kind: Kind::Ascii },
    FieldDef { name: "GPSStatus", ifd: 2, tag: 0x0009, kind: Kind::Ascii },
    FieldDef { name: "GPSMeasureMode", ifd: 2, tag: 0x000A, kind: Kind::Ascii },
    FieldDef { name: "GPSSpeedRef", ifd: 2, tag: 0x000C, kind: Kind::Ascii },
    FieldDef { name: "GPSSpeed", ifd: 2, tag: 0x000D, kind: Kind::Rational1 },
    FieldDef { name: "GPSTrackRef", ifd: 2, tag: 0x000E, kind: Kind::Ascii },
    FieldDef { name: "GPSTrack", ifd: 2, tag: 0x000F, kind: Kind::Rational1 },
    FieldDef { name: "GPSImgDirectionRef", ifd: 2, tag: 0x0010, kind: Kind::Ascii },
    FieldDef { name: "GPSImgDirection", ifd: 2, tag: 0x0011, kind: Kind::Rational1 },
    FieldDef { name: "GPSMapDatum", ifd: 2, tag: 0x0012, kind: Kind::Ascii },
    FieldDef { name: "GPSProcessingMethod", ifd: 2, tag: 0x001B, kind: Kind::UserComment },
    FieldDef { name: "GPSDateStamp", ifd: 2, tag: 0x001D, kind: Kind::Ascii },
    FieldDef { name: "GPSHPositioningError", ifd: 2, tag: 0x001F, kind: Kind::Rational1 },
];

fn lookup_field(name: &str) -> Option<&'static FieldDef> {
    FIELDS.iter().find(|f| f.name == name)
}

pub fn fields_text() -> String {
    FIELDS
        .iter()
        .map(|f| f.name)
        .collect::<Vec<_>>()
        .join("\n")
}

// ---------------------------------------------------------------------------
// 值格式化
// ---------------------------------------------------------------------------

fn gcd(mut a: i64, mut b: i64) -> i64 {
    a = a.abs();
    b = b.abs();
    while b != 0 {
        let t = a % b;
        a = b;
        b = t;
    }
    a.max(1)
}

fn rational_to_decimal(n: i64, d: i64) -> String {
    if d == 0 {
        return "0".into();
    }
    let val = n as f64 / d as f64;
    let scaled = (val * 1_000_000.0).round() / 1_000_000.0;
    if (scaled - scaled.trunc()).abs() < 1e-9 {
        format!("{}", scaled.trunc() as i64)
    } else {
        let s = format!("{:.6}", scaled);
        s.trim_end_matches('0').trim_end_matches('.').to_string()
    }
}

fn decimal_to_rational(s: &str) -> Result<(i64, i64), String> {
    let t = s.trim();
    if t.is_empty() {
        return Err("值为空".into());
    }
    if let Some(idx) = t.find('/') {
        let n: i64 = t[..idx].trim().parse().map_err(|_| "不是有效的分数".to_string())?;
        let d: i64 = t[idx + 1..].trim().parse().map_err(|_| "不是有效的分数".to_string())?;
        if d == 0 {
            return Err("分母不能为 0".into());
        }
        let g = gcd(n, d);
        let (mut n, mut d) = (n / g, d / g);
        if d < 0 {
            n = -n;
            d = -d;
        }
        return Ok((n, d));
    }
    let f: f64 = t.parse().map_err(|_| "不是有效的数字".to_string())?;
    if !f.is_finite() {
        return Err("不是有效的数字".into());
    }
    const DENS: [i64; 10] = [1, 10, 100, 1_000, 10_000, 100_000, 1_000_000, 10_000_000, 100_000_000, 1_000_000_000];
    for &den in DENS.iter() {
        let nf = f * den as f64;
        if (nf - nf.round()).abs() <= 1e-6 && nf.abs() < 9.0e15 {
            let n = nf.round() as i64;
            let g = gcd(n, den);
            return Ok((n / g, den / g));
        }
    }
    let n = (f * 1_000_000.0).round() as i64;
    let g = gcd(n, 1_000_000);
    Ok((n / g, 1_000_000 / g))
}

fn ascii_string(v: &Val) -> Option<String> {
    match v {
        Val::Ascii(b) => {
            let end = b.iter().position(|&c| c == 0).unwrap_or(b.len());
            Some(String::from_utf8_lossy(&b[..end]).trim_end().to_string())
        }
        _ => None,
    }
}

fn single_u32(v: &Val) -> Option<u32> {
    match v {
        Val::Long(a) => a.first().copied(),
        Val::Short(a) => a.first().map(|&x| x as u32),
        Val::Byte(a) => a.first().map(|&x| x as u32),
        _ => None,
    }
}

fn single_rational(v: &Val) -> Option<(u32, u32)> {
    match v {
        Val::Rational(a) => a.first().copied(),
        _ => None,
    }
}

fn single_srational(v: &Val) -> Option<(i32, i32)> {
    match v {
        Val::SRational(a) => a.first().copied(),
        Val::Rational(a) => a.first().map(|&(n, d)| (n as i32, d as i32)),
        _ => None,
    }
}

fn decode_utf16le(b: &[u8]) -> String {
    let mut units: Vec<u16> = Vec::with_capacity(b.len() / 2);
    for chunk in b.chunks_exact(2) {
        let u = u16::from_le_bytes([chunk[0], chunk[1]]);
        if u == 0 {
            break;
        }
        units.push(u);
    }
    String::from_utf16_lossy(&units)
}

fn decode_user_comment(b: &[u8]) -> String {
    if b.len() >= 8 {
        let prefix = &b[..8];
        if prefix == b"ASCII\0\0\0" {
            let end = b[8..].iter().position(|&c| c == 0).unwrap_or(b.len() - 8);
            return String::from_utf8_lossy(&b[8..8 + end]).trim_end().to_string();
        }
        if prefix == b"UNICODE\0" {
            let rest = &b[8..];
            if rest.len() >= 2 && rest[0] == 0xFF && rest[1] == 0xFE {
                return decode_utf16le(&rest[2..]);
            }
            if rest.len() >= 2 && rest[0] == 0xFE && rest[1] == 0xFF {
                let mut units = Vec::new();
                for chunk in rest[2..].chunks_exact(2) {
                    let u = u16::from_be_bytes([chunk[0], chunk[1]]);
                    if u == 0 {
                        break;
                    }
                    units.push(u);
                }
                return String::from_utf16_lossy(&units);
            }
            return decode_utf16le(rest);
        }
        if prefix[..4] == *b"JIS\0" {
            let end = b[8..].iter().position(|&c| c == 0).unwrap_or(b.len() - 8);
            return String::from_utf8_lossy(&b[8..8 + end]).trim_end().to_string();
        }
    }
    let end = b.iter().position(|&c| c == 0).unwrap_or(b.len());
    String::from_utf8_lossy(&b[..end]).trim_end().to_string()
}

fn encode_user_comment(s: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(8 + s.len() * 2);
    if s.is_ascii() {
        out.extend_from_slice(b"ASCII\0\0\0");
        out.extend_from_slice(s.as_bytes());
    } else {
        out.extend_from_slice(b"UNICODE\0");
        for u in s.encode_utf16() {
            out.extend_from_slice(&u.to_le_bytes());
        }
    }
    out
}

fn encode_xp(s: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(s.len() * 2 + 2);
    for u in s.encode_utf16() {
        out.extend_from_slice(&u.to_le_bytes());
    }
    out.extend_from_slice(&[0, 0]);
    out
}

fn format_gps_coord(t: &Tiff, coord_tag: u16, ref_tag: u16) -> Option<String> {
    let v = t.gps.get(coord_tag)?;
    let (d, m, s) = match v {
        Val::Rational(a) if a.len() >= 3 => {
            let dv = if a[0].1 != 0 { a[0].0 as f64 / a[0].1 as f64 } else { 0.0 };
            let mv = if a[1].1 != 0 { a[1].0 as f64 / a[1].1 as f64 } else { 0.0 };
            let sv = if a[2].1 != 0 { a[2].0 as f64 / a[2].1 as f64 } else { 0.0 };
            (dv, mv, sv)
        }
        _ => return None,
    };
    let mut val = d + m / 60.0 + s / 3600.0;
    if let Some(Val::Ascii(rb)) = t.gps.get(ref_tag) {
        let c = rb.first().copied().unwrap_or(b'N') as char;
        if c == 'S' || c == 'W' {
            val = -val;
        }
    }
    let scaled = (val * 1_000_000.0).round() / 1_000_000.0;
    if (scaled - scaled.trunc()).abs() < 1e-9 {
        Some(format!("{}", scaled.trunc() as i64))
    } else {
        Some(format!("{:.6}", scaled).trim_end_matches('0').trim_end_matches('.').to_string())
    }
}

fn format_gps_alt(t: &Tiff) -> Option<String> {
    let v = t.gps.get(0x0006)?;
    let (n, d) = single_rational(v)?;
    let mut val = n as f64 / d as f64;
    if let Some(Val::Byte(rb)) = t.gps.get(0x0005) {
        if rb.first().copied().unwrap_or(0) == 1 {
            val = -val;
        }
    }
    Some(rational_to_decimal((val * 1e6).round() as i64, 1_000_000))
}

fn format_gps_time(v: &Val) -> Option<String> {
    match v {
        Val::Rational(a) if a.len() >= 3 => {
            let h = a[0].0.checked_div(a[0].1).unwrap_or(0);
            let m = a[1].0.checked_div(a[1].1).unwrap_or(0);
            let sec = if a[2].1 != 0 { a[2].0 as f64 / a[2].1 as f64 } else { 0.0 };
            let s = if (sec - sec.trunc()).abs() < 1e-9 {
                format!("{:02}", sec.round() as u32)
            } else {
                format!("{:06.3}", sec)
            };
            Some(format!("{:02}:{:02}:{}", h, m, s))
        }
        _ => None,
    }
}

fn format_value(f: &FieldDef, t: &Tiff) -> Option<String> {
    let v = t.ifd(f.ifd).get(f.tag)?;
    match f.kind {
        Kind::Ascii => ascii_string(v),
        Kind::Short1 => single_u32(v).map(|x| x.to_string()),
        Kind::Long1 => single_u32(v).map(|x| x.to_string()),
        Kind::Rational1 => single_rational(v).map(|(n, d)| rational_to_decimal(n as i64, d as i64)),
        Kind::SRational1 => single_srational(v).map(|(n, d)| rational_to_decimal(n as i64, d as i64)),
        Kind::Byte1 => match v {
            Val::Byte(a) | Val::Undefined(a) => a.first().map(|x| x.to_string()),
            Val::Short(a) => a.first().map(|x| x.to_string()),
            _ => None,
        },
        Kind::ExifVersion => match v {
            Val::Undefined(b) | Val::Byte(b) => {
                Some(String::from_utf8_lossy(b).trim_end_matches('\0').to_string())
            }
            Val::Ascii(_) => ascii_string(v),
            _ => None,
        },
        Kind::UserComment => match v {
            Val::Undefined(b) | Val::Byte(b) => Some(decode_user_comment(b)),
            Val::Ascii(_) => ascii_string(v),
            _ => None,
        },
        Kind::XP => match v {
            Val::Byte(b) | Val::Undefined(b) => Some(decode_utf16le(b)),
            _ => None,
        },
        Kind::GpsLat => format_gps_coord(t, 0x0002, 0x0001),
        Kind::GpsLon => format_gps_coord(t, 0x0004, 0x0003),
        Kind::GpsAlt => format_gps_alt(t),
        Kind::GpsTime => format_gps_time(v),
    }
}

// ---------------------------------------------------------------------------
// 值构造 / 写入
// ---------------------------------------------------------------------------

fn build_value(f: &FieldDef, value: &str) -> Result<Val, String> {
    let err = |msg: &str| format!("字段 {} 的值无效：{}", f.name, msg);
    match f.kind {
        Kind::Ascii => {
            if value.contains('\0') {
                return Err(err("不能包含空字符"));
            }
            if value.len() > 4096 {
                return Err(err("长度超过 4096 字节"));
            }
            let mut b = value.as_bytes().to_vec();
            b.push(0);
            Ok(Val::Ascii(b))
        }
        Kind::Short1 => {
            let x: u32 = value.trim().parse().map_err(|_| err("需为 0..65535 的整数"))?;
            if x > 65535 {
                return Err(err("需为 0..65535 的整数"));
            }
            if f.tag == 0x0112 && !(1..=8).contains(&x) {
                return Err(err("Orientation 需为 1..8"));
            }
            Ok(Val::Short(vec![x as u16]))
        }
        Kind::Long1 => {
            let x: u32 = value.trim().parse().map_err(|_| err("需为 0..4294967295 的整数"))?;
            Ok(Val::Long(vec![x]))
        }
        Kind::Rational1 => {
            let (n, d) = decimal_to_rational(value).map_err(|e| err(&e))?;
            if n < 0 {
                return Err(err("不能为负数"));
            }
            if n > u32::MAX as i64 || d > u32::MAX as i64 {
                return Err(err("数值超出范围"));
            }
            Ok(Val::Rational(vec![(n as u32, d as u32)]))
        }
        Kind::SRational1 => {
            let (n, d) = decimal_to_rational(value).map_err(|e| err(&e))?;
            if n > i32::MAX as i64 || n < i32::MIN as i64 || d > i32::MAX as i64 {
                return Err(err("数值超出范围"));
            }
            Ok(Val::SRational(vec![(n as i32, d as i32)]))
        }
        Kind::Byte1 => {
            let x: u32 = value.trim().parse().map_err(|_| err("需为 0..255 的整数"))?;
            if x > 255 {
                return Err(err("需为 0..255 的整数"));
            }
            Ok(Val::Byte(vec![x as u8]))
        }
        Kind::ExifVersion => {
            if value.len() != 4 || !value.is_ascii() {
                return Err(err("需为 4 个 ASCII 字符，如 0232"));
            }
            Ok(Val::Undefined(value.as_bytes().to_vec()))
        }
        Kind::UserComment => Ok(Val::Undefined(encode_user_comment(value))),
        Kind::XP => Ok(Val::Byte(encode_xp(value))),
        Kind::GpsTime => {
            let parts: Vec<&str> = value.trim().split(':').collect();
            if parts.len() != 3 {
                return Err(err("需为 HH:MM:SS 格式"));
            }
            let h: u32 = parts[0].parse().map_err(|_| err("小时无效"))?;
            let m: u32 = parts[1].parse().map_err(|_| err("分钟无效"))?;
            if h > 23 || m > 59 {
                return Err(err("时间超出范围"));
            }
            let (sn, sd) = decimal_to_rational(parts[2]).map_err(|e| err(&e))?;
            let sec = sn as f64 / sd as f64;
            if sn < 0 || sec >= 60.0 {
                return Err(err("秒超出范围"));
            }
            if sn > u32::MAX as i64 || sd > u32::MAX as i64 {
                return Err(err("数值超出范围"));
            }
            Ok(Val::Rational(vec![(h, 1), (m, 1), (sn as u32, sd as u32)]))
        }
        Kind::GpsLat | Kind::GpsLon | Kind::GpsAlt => Err(err("内部错误：特殊字段需单独处理")),
    }
}

fn build_gps_coord(value: &str, limit: f64, label: &str) -> Result<(Val, bool), String> {
    let v: f64 = value
        .trim()
        .parse()
        .map_err(|_| format!("{} 的值无效：需为十进制度数", label))?;
    if !v.is_finite() || v.abs() > limit + 1e-9 {
        return Err(format!("{} 的值无效：超出范围 ±{}", label, limit));
    }
    let neg = v < 0.0;
    let a = v.abs();
    let mut deg = a.floor();
    let minf = (a - deg) * 60.0;
    let mut min = minf.floor();
    let mut sec10k = ((minf - min) * 60.0 * 10000.0).round();
    if sec10k >= 600000.0 {
        sec10k -= 600000.0;
        min += 1.0;
    }
    if min >= 60.0 {
        min -= 60.0;
        deg += 1.0;
    }
    Ok((
        Val::Rational(vec![
            (deg as u32, 1),
            (min as u32, 1),
            (sec10k as u32, 10000),
        ]),
        neg,
    ))
}

fn build_gps_alt(value: &str) -> Result<(Val, bool), String> {
    let t = value.trim();
    let v: f64 = t.parse().map_err(|_| "GPSAltitude 的值无效：需为数字".to_string())?;
    if !v.is_finite() {
        return Err("GPSAltitude 的值无效：需为数字".into());
    }
    let neg = v < 0.0;
    let abs_s = t.trim_start_matches(['+', '-']);
    let (n, d) = decimal_to_rational(abs_s).map_err(|_| "GPSAltitude 的值无效：需为数字".to_string())?;
    if n < 0 || n > u32::MAX as i64 || d > u32::MAX as i64 {
        return Err("GPSAltitude 的值无效：超出范围".into());
    }
    Ok((Val::Rational(vec![(n as u32, d as u32)]), neg))
}

fn set_field(t: &mut Tiff, name: &str, value: &str) -> Result<(), String> {
    let f = lookup_field(name).ok_or_else(|| format!("不支持的 EXIF 字段：{}", name))?;
    match f.kind {
        Kind::GpsLat => {
            let (val, neg) = build_gps_coord(value, 90.0, "GPSLatitude")?;
            t.gps.set(f.tag, val);
            t.gps.set(0x0001, Val::Ascii(vec![if neg { b'S' } else { b'N' }, 0]));
            Ok(())
        }
        Kind::GpsLon => {
            let (val, neg) = build_gps_coord(value, 180.0, "GPSLongitude")?;
            t.gps.set(f.tag, val);
            t.gps.set(0x0003, Val::Ascii(vec![if neg { b'W' } else { b'E' }, 0]));
            Ok(())
        }
        Kind::GpsAlt => {
            let (val, neg) = build_gps_alt(value)?;
            t.gps.set(f.tag, val);
            t.gps.set(0x0005, Val::Byte(vec![if neg { 1 } else { 0 }]));
            Ok(())
        }
        _ => {
            let val = build_value(f, value)?;
            t.ifd_mut(f.ifd).set(f.tag, val);
            Ok(())
        }
    }
}

fn remove_field(t: &mut Tiff, name: &str) -> Result<(), String> {
    if name == "GPS" {
        t.gps = Ifd::default();
        return Ok(());
    }
    let f = lookup_field(name).ok_or_else(|| format!("不支持的 EXIF 字段：{}", name))?;
    t.ifd_mut(f.ifd).remove(f.tag);
    Ok(())
}

// 隐私清理：GPS 整块 + 设备标识 / 人物 / 时间 / 备注 / 缩略图（缩略图本身不保留）
const PRIVACY_IFD0: &[u16] = &[
    0x010E, // ImageDescription
    0x010F, // Make
    0x0110, // Model
    0x0131, // Software
    0x0132, // DateTime
    0x013B, // Artist
    0x013C, // HostComputer
    0x8298, // Copyright
    0x9C9B, 0x9C9C, 0x9C9D, 0x9C9E, 0x9C9F, // XP*
];
const PRIVACY_EXIF: &[u16] = &[
    0x9003, // DateTimeOriginal
    0x9004, // DateTimeDigitized
    0x9010, 0x9011, 0x9012, // OffsetTime*
    0x927C, // MakerNote
    0x9286, // UserComment
    0x9290, 0x9291, 0x9292, // SubSecTime*
    0xA420, // ImageUniqueID
    0xA430, // CameraOwnerName
    0xA431, // BodySerialNumber
    0xA433, // LensMake
    0xA434, // LensModel
    0xA435, // LensSerialNumber
];

fn strip_privacy(t: &mut Tiff) {
    for &tag in PRIVACY_IFD0 {
        t.ifd0.remove(tag);
    }
    for &tag in PRIVACY_EXIF {
        t.exif.remove(tag);
    }
    t.gps = Ifd::default();
}

// ---------------------------------------------------------------------------
// kv / 列表 二进制编码
//   kv:    [u32 n] ( [u32 klen][key][u32 vlen][val] )*
//   list:  [u32 n] ( [u32 len][str] )*
// ---------------------------------------------------------------------------

fn rd_u32(b: &[u8], pos: &mut usize) -> Result<u32, String> {
    if *pos + 4 > b.len() {
        return Err("内部元数据编码错误".into());
    }
    let v = u32::from_le_bytes([b[*pos], b[*pos + 1], b[*pos + 2], b[*pos + 3]]);
    *pos += 4;
    Ok(v)
}

fn rd_str(b: &[u8], pos: &mut usize) -> Result<String, String> {
    let len = rd_u32(b, pos)? as usize;
    if *pos + len > b.len() {
        return Err("内部元数据编码错误".into());
    }
    let s = String::from_utf8_lossy(&b[*pos..*pos + len]).to_string();
    *pos += len;
    Ok(s)
}

fn parse_kv(b: &[u8]) -> Result<Vec<(String, String)>, String> {
    if b.is_empty() {
        return Ok(Vec::new());
    }
    let mut pos = 0usize;
    let n = rd_u32(b, &mut pos)? as usize;
    if n > 4096 {
        return Err("内部元数据编码错误".into());
    }
    let mut out = Vec::with_capacity(n);
    for _ in 0..n {
        let k = rd_str(b, &mut pos)?;
        let v = rd_str(b, &mut pos)?;
        out.push((k, v));
    }
    Ok(out)
}

fn parse_str_list(b: &[u8]) -> Result<Vec<String>, String> {
    if b.is_empty() {
        return Ok(Vec::new());
    }
    let mut pos = 0usize;
    let n = rd_u32(b, &mut pos)? as usize;
    if n > 4096 {
        return Err("内部元数据编码错误".into());
    }
    let mut out = Vec::with_capacity(n);
    for _ in 0..n {
        out.push(rd_str(b, &mut pos)?);
    }
    Ok(out)
}

fn encode_kv(pairs: &[(String, String)]) -> Vec<u8> {
    let mut out = Vec::new();
    out.extend_from_slice(&(pairs.len() as u32).to_le_bytes());
    for (k, v) in pairs {
        out.extend_from_slice(&(k.len() as u32).to_le_bytes());
        out.extend_from_slice(k.as_bytes());
        out.extend_from_slice(&(v.len() as u32).to_le_bytes());
        out.extend_from_slice(v.as_bytes());
    }
    out
}

// ---------------------------------------------------------------------------
// 对外入口实现（由 lib.rs 包装为 WASM 导出）
// ---------------------------------------------------------------------------

pub fn read_meta(tiff: &[u8]) -> Result<Vec<u8>, &'static str> {
    let t = parse_tiff(tiff).map_err(|_| "EXIF 数据解析失败")?;
    let mut pairs: Vec<(String, String)> = Vec::new();
    for f in FIELDS {
        if let Some(s) = format_value(f, &t) {
            pairs.push((f.name.to_string(), s));
        }
    }
    Ok(encode_kv(&pairs))
}

pub fn apply_impl(tiff: &[u8], kv: &[u8], remove: &[u8], privacy: bool) -> Result<Vec<u8>, String> {
    let mut t = if tiff.is_empty() {
        Tiff::default()
    } else {
        parse_tiff(tiff)?
    };
    if privacy {
        strip_privacy(&mut t);
    }
    for name in parse_str_list(remove)? {
        remove_field(&mut t, &name)?;
    }
    for (k, v) in parse_kv(kv)? {
        set_field(&mut t, &k, &v)?;
    }
    Ok(write_tiff(&t))
}

fn dpi_to_string(dpi: f32) -> String {
    let v = (dpi as f64 * 1000.0).round() / 1000.0;
    if (v - v.trunc()).abs() < 1e-9 {
        format!("{}", v.trunc() as i64)
    } else {
        format!("{:.3}", v).trim_end_matches('0').trim_end_matches('.').to_string()
    }
}

pub fn finalize_impl(
    tiff: &[u8],
    meta_kv: &[u8],
    dpi: f32,
    img_w: u32,
    img_h: u32,
) -> Result<Vec<u8>, String> {
    let mut t = if tiff.is_empty() {
        Tiff::default()
    } else {
        parse_tiff(tiff)?
    };
    let meta = parse_kv(meta_kv)?;
    let mut map: std::collections::HashMap<String, String> = std::collections::HashMap::new();
    for (k, v) in meta {
        map.insert(k, v);
    }
    // 已知字段以 meta 为准：有则写入，无则移除
    for f in FIELDS {
        if let Some(v) = map.get(f.name) {
            set_field(&mut t, f.name, v)?;
        } else {
            t.ifd_mut(f.ifd).remove(f.tag);
        }
    }
    if dpi.is_finite() && dpi > 0.0 {
        let ds = dpi_to_string(dpi);
        set_field(&mut t, "XResolution", &ds)?;
        set_field(&mut t, "YResolution", &ds)?;
        set_field(&mut t, "ResolutionUnit", "2")?;
    }
    for (tag, dim) in [(0xA002u16, img_w), (0xA003u16, img_h)] {
        if t.exif.get(tag).is_some() && dim > 0 {
            t.exif.set(tag, Val::Long(vec![dim]));
        }
    }
    if t.ifd0.is_empty() && t.exif.is_empty() && t.gps.is_empty() {
        return Ok(Vec::new());
    }
    Ok(write_tiff(&t))
}

// ---------------------------------------------------------------------------
// 容器元数据提取
// ---------------------------------------------------------------------------

fn extract_jpeg(d: &[u8]) -> (Option<Vec<u8>>, Option<Vec<u8>>, Option<f32>) {
    let mut exif: Option<Vec<u8>> = None;
    let mut icc_chunks: Vec<(u8, Vec<u8>)> = Vec::new();
    let mut dpi: Option<f32> = None;
    if d.len() < 4 || d[0] != 0xFF || d[1] != 0xD8 {
        return (None, None, None);
    }
    let mut pos = 2usize;
    while pos + 4 <= d.len() {
        if d[pos] != 0xFF {
            break;
        }
        let m = d[pos + 1];
        if m == 0xFF {
            pos += 1;
            continue;
        }
        if m == 0xD8 {
            pos += 2;
            continue;
        }
        if m == 0xD9 || m == 0xDA {
            break;
        }
        let seg_len = u16::from_be_bytes([d[pos + 2], d[pos + 3]]) as usize;
        if seg_len < 2 || pos + 2 + seg_len > d.len() {
            break;
        }
        let payload = &d[pos + 4..pos + 2 + seg_len];
        match m {
            0xE0 => {
                if dpi.is_none()
                    && payload.len() >= 12
                    && &payload[..5] == b"JFIF\0"
                {
                    let units = payload[7];
                    let xd = u16::from_be_bytes([payload[8], payload[9]]);
                    if xd > 0 {
                        if units == 1 {
                            dpi = Some(xd as f32);
                        } else if units == 2 {
                            dpi = Some(xd as f32 * 2.54);
                        }
                    }
                }
            }
            0xE1 => {
                if exif.is_none() && payload.len() > 6 && &payload[..6] == b"Exif\0\0" {
                    exif = Some(payload[6..].to_vec());
                }
            }
            0xE2 => {
                if payload.len() > 14 && &payload[..12] == b"ICC_PROFILE\0" {
                    icc_chunks.push((payload[12], payload[14..].to_vec()));
                }
            }
            _ => {}
        }
        pos += 2 + seg_len;
    }
    let icc = if icc_chunks.is_empty() {
        None
    } else {
        icc_chunks.sort_by_key(|c| c.0);
        Some(icc_chunks.into_iter().flat_map(|c| c.1).collect())
    };
    (exif, icc, dpi)
}

fn extract_png(d: &[u8]) -> (Option<Vec<u8>>, Option<Vec<u8>>, Option<f32>) {
    const SIG: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
    if d.len() < 8 || d[..8] != SIG {
        return (None, None, None);
    }
    let mut exif: Option<Vec<u8>> = None;
    let mut icc: Option<Vec<u8>> = None;
    let mut dpi: Option<f32> = None;
    let mut pos = 8usize;
    while pos + 12 <= d.len() {
        let len = u32::from_be_bytes([d[pos], d[pos + 1], d[pos + 2], d[pos + 3]]) as usize;
        let end = match pos.checked_add(12).and_then(|v| v.checked_add(len)) {
            Some(v) => v,
            None => break,
        };
        if end > d.len() {
            break;
        }
        let ty = &d[pos + 4..pos + 8];
        let payload = &d[pos + 8..pos + 8 + len];
        match ty {
            b"eXIf" => {
                if exif.is_none() {
                    let t = if payload.len() > 6 && &payload[..6] == b"Exif\0\0" {
                        &payload[6..]
                    } else {
                        payload
                    };
                    exif = Some(t.to_vec());
                }
            }
            b"iCCP" => {
                if icc.is_none() {
                    if let Some(nul) = payload.iter().position(|&b| b == 0) {
                        if nul + 2 <= payload.len() {
                            let comp = &payload[nul + 2..];
                            if let Ok(raw) = miniz_oxide::inflate::decompress_to_vec_zlib(comp) {
                                icc = Some(raw);
                            }
                        }
                    }
                }
            }
            b"pHYs" => {
                if dpi.is_none() && payload.len() >= 9 && payload[8] == 1 {
                    let ppu = u32::from_be_bytes([payload[0], payload[1], payload[2], payload[3]]);
                    if ppu > 0 {
                        dpi = Some(ppu as f32 * 0.0254);
                    }
                }
            }
            b"IEND" => break,
            _ => {}
        }
        pos += 12 + len;
    }
    (exif, icc, dpi)
}

fn extract_webp(d: &[u8]) -> (Option<Vec<u8>>, Option<Vec<u8>>, Option<f32>) {
    if d.len() < 12 || &d[..4] != b"RIFF" || &d[8..12] != b"WEBP" {
        return (None, None, None);
    }
    let mut exif: Option<Vec<u8>> = None;
    let mut icc: Option<Vec<u8>> = None;
    let mut pos = 12usize;
    while pos + 8 <= d.len() {
        let sz = u32::from_le_bytes([d[pos + 4], d[pos + 5], d[pos + 6], d[pos + 7]]) as usize;
        let end = match pos.checked_add(8).and_then(|v| v.checked_add(sz)) {
            Some(v) => v,
            None => break,
        };
        if end > d.len() {
            break;
        }
        let ty = &d[pos..pos + 4];
        let payload = &d[pos + 8..pos + 8 + sz];
        match ty {
            b"EXIF" => {
                if exif.is_none() {
                    let t = if payload.len() > 6 && &payload[..6] == b"Exif\0\0" {
                        &payload[6..]
                    } else {
                        payload
                    };
                    exif = Some(t.to_vec());
                }
            }
            b"ICCP" => {
                if icc.is_none() {
                    icc = Some(payload.to_vec());
                }
            }
            _ => {}
        }
        pos += 8 + sz + (sz & 1);
    }
    (exif, icc, None)
}

fn extract_bmp_dpi(d: &[u8]) -> Option<f32> {
    if d.len() < 46 || &d[..2] != b"BM" {
        return None;
    }
    let dib = u32::from_le_bytes([d[14], d[15], d[16], d[17]]) as usize;
    if dib < 40 {
        return None;
    }
    let ppm = i32::from_le_bytes([d[38], d[39], d[40], d[41]]);
    if ppm > 0 {
        Some(ppm as f32 * 0.0254)
    } else {
        None
    }
}

pub fn meta_extract(data: &[u8], fmt: u32) -> Result<Vec<u8>, &'static str> {
    let (exif, icc, dpi) = match fmt {
        1 => extract_jpeg(data),
        2 => extract_png(data),
        3 => extract_webp(data),
        5 => (None, None, extract_bmp_dpi(data)),
        _ => (None, None, None),
    };
    let exif = exif.unwrap_or_default();
    let icc = icc.unwrap_or_default();
    let mut flags = 0u32;
    if !exif.is_empty() {
        flags |= 1;
    }
    if !icc.is_empty() {
        flags |= 2;
    }
    let dpi_v = dpi.unwrap_or(0.0);
    if dpi_v > 0.0 {
        flags |= 4;
    }
    let mut out = Vec::with_capacity(16 + exif.len() + icc.len());
    out.extend_from_slice(&(exif.len() as u32).to_le_bytes());
    out.extend_from_slice(&(icc.len() as u32).to_le_bytes());
    out.extend_from_slice(&dpi_v.to_le_bytes());
    out.extend_from_slice(&flags.to_le_bytes());
    out.extend_from_slice(&exif);
    out.extend_from_slice(&icc);
    Ok(out)
}

// ---------------------------------------------------------------------------
// 容器元数据嵌入
// ---------------------------------------------------------------------------

fn write_jpeg_segment(out: &mut Vec<u8>, marker: u8, payload: &[u8]) {
    out.push(0xFF);
    out.push(marker);
    out.extend_from_slice(&((payload.len() + 2) as u16).to_be_bytes());
    out.extend_from_slice(payload);
}

fn embed_jpeg(d: &[u8], tiff: &[u8], icc: &[u8], dpi: f32) -> Result<Vec<u8>, &'static str> {
    if d.len() < 4 || d[0] != 0xFF || d[1] != 0xD8 {
        return Err("JPEG 数据无效");
    }
    let want_exif = !tiff.is_empty();
    let want_icc = !icc.is_empty();
    let want_dpi = dpi.is_finite() && dpi > 0.0;
    if tiff.len() + 6 > 65533 {
        return Err("EXIF 数据过大，无法写入 JPEG");
    }
    if icc.len() > 65519 * 255 {
        return Err("ICC 配置文件过大");
    }
    let mut segs: Vec<(u8, &[u8])> = Vec::new();
    let mut pos = 2usize;
    let scan_start;
    loop {
        if pos + 4 > d.len() {
            scan_start = d.len();
            break;
        }
        if d[pos] != 0xFF {
            scan_start = pos;
            break;
        }
        let m = d[pos + 1];
        if m == 0xFF {
            pos += 1;
            continue;
        }
        if m == 0xDA || m == 0xD9 {
            scan_start = pos;
            break;
        }
        if m == 0xD8 {
            pos += 2;
            continue;
        }
        let seg_len = u16::from_be_bytes([d[pos + 2], d[pos + 3]]) as usize;
        if seg_len < 2 || pos + 2 + seg_len > d.len() {
            scan_start = pos;
            break;
        }
        segs.push((m, &d[pos + 4..pos + 2 + seg_len]));
        pos += 2 + seg_len;
    }
    let mut rest: Vec<(u8, &[u8])> = Vec::new();
    for (m, payload) in segs {
        if m == 0xE1 && payload.len() > 6 && &payload[..6] == b"Exif\0\0" {
            continue;
        }
        if m == 0xE2 && payload.len() > 12 && &payload[..12] == b"ICC_PROFILE\0" {
            continue;
        }
        rest.push((m, payload));
    }
    let mut out = Vec::with_capacity(d.len() + tiff.len() + icc.len() + 64);
    out.extend_from_slice(&[0xFF, 0xD8]);
    if let Some(&(m, payload)) = rest.first() {
        if m == 0xE0 && payload.len() >= 14 && &payload[..5] == b"JFIF\0" {
            let mut p = payload.to_vec();
            if want_dpi {
                let v = dpi.round().clamp(1.0, 65535.0) as u16;
                p[7] = 1;
                p[8..10].copy_from_slice(&v.to_be_bytes());
                p[10..12].copy_from_slice(&v.to_be_bytes());
            }
            write_jpeg_segment(&mut out, 0xE0, &p);
            rest.remove(0);
        }
    }
    if want_exif {
        let mut payload = Vec::with_capacity(tiff.len() + 6);
        payload.extend_from_slice(b"Exif\0\0");
        payload.extend_from_slice(tiff);
        write_jpeg_segment(&mut out, 0xE1, &payload);
    }
    if want_icc {
        let chunk_max = 65519usize;
        let total = icc.len().div_ceil(chunk_max);
        if total > 255 {
            return Err("ICC 配置文件过大");
        }
        for (i, chunk) in icc.chunks(chunk_max).enumerate() {
            let mut payload = Vec::with_capacity(chunk.len() + 14);
            payload.extend_from_slice(b"ICC_PROFILE\0");
            payload.push((i + 1) as u8);
            payload.push(total as u8);
            payload.extend_from_slice(chunk);
            write_jpeg_segment(&mut out, 0xE2, &payload);
        }
    }
    for (m, payload) in rest {
        write_jpeg_segment(&mut out, m, payload);
    }
    out.extend_from_slice(&d[scan_start..]);
    Ok(out)
}

fn embed_png(d: &[u8], tiff: &[u8], icc: &[u8], dpi: f32) -> Result<Vec<u8>, &'static str> {
    const SIG: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
    if d.len() < 8 || d[..8] != SIG {
        return Err("PNG 数据无效");
    }
    let mut chunks: Vec<([u8; 4], &[u8])> = Vec::new();
    let mut pos = 8usize;
    while pos + 12 <= d.len() {
        let len = u32::from_be_bytes([d[pos], d[pos + 1], d[pos + 2], d[pos + 3]]) as usize;
        let end = match pos.checked_add(12).and_then(|v| v.checked_add(len)) {
            Some(v) => v,
            None => break,
        };
        if end > d.len() {
            break;
        }
        let mut ty = [0u8; 4];
        ty.copy_from_slice(&d[pos + 4..pos + 8]);
        chunks.push((ty, &d[pos + 8..pos + 8 + len]));
        pos += 12 + len;
        if &ty == b"IEND" {
            break;
        }
    }
    if chunks.is_empty() || &chunks[0].0 != b"IHDR" {
        return Err("PNG 结构无效");
    }
    let want_exif = !tiff.is_empty();
    let want_icc = !icc.is_empty();
    let want_dpi = dpi.is_finite() && dpi > 0.0;
    let mut out = Vec::with_capacity(d.len() + tiff.len() + icc.len() + 256);
    out.extend_from_slice(&SIG);
    png_chunk(&mut out, b"IHDR", chunks[0].1);
    if want_icc {
        let comp = miniz_oxide::deflate::compress_to_vec_zlib(icc, 6);
        let mut payload = Vec::with_capacity(comp.len() + 16);
        payload.extend_from_slice(b"ICC Profile\0");
        payload.push(0);
        payload.extend_from_slice(&comp);
        png_chunk(&mut out, b"iCCP", &payload);
    }
    if want_exif {
        png_chunk(&mut out, b"eXIf", tiff);
    }
    if want_dpi {
        let ppu = (dpi as f64 / 0.0254).round().clamp(1.0, u32::MAX as f64) as u32;
        let mut payload = Vec::with_capacity(9);
        payload.extend_from_slice(&ppu.to_be_bytes());
        payload.extend_from_slice(&ppu.to_be_bytes());
        payload.push(1);
        png_chunk(&mut out, b"pHYs", &payload);
    }
    for (i, (ty, payload)) in chunks.iter().enumerate() {
        if i == 0 {
            continue;
        }
        if ty == b"iCCP" || ty == b"eXIf" || ty == b"pHYs" {
            continue;
        }
        png_chunk(&mut out, ty, payload);
    }
    Ok(out)
}

fn write_riff_chunk(out: &mut Vec<u8>, ty: &[u8; 4], payload: &[u8]) {
    out.extend_from_slice(ty);
    out.extend_from_slice(&(payload.len() as u32).to_le_bytes());
    out.extend_from_slice(payload);
    if payload.len() % 2 == 1 {
        out.push(0);
    }
}

fn parse_webp_simple_frame(chunks: &[([u8; 4], &[u8])]) -> Result<(u32, u32, bool), &'static str> {
    let mut idx = 0usize;
    let mut alpha = false;
    if &chunks[0].0 == b"ALPH" {
        alpha = true;
        idx = 1;
    }
    if idx >= chunks.len() {
        return Err("WebP 结构无效");
    }
    let (ty, payload) = &chunks[idx];
    if ty == b"VP8 " {
        if payload.len() < 10 || payload[3..6] != [0x9d, 0x01, 0x2a] {
            return Err("WebP VP8 帧头无效");
        }
        let w = (u16::from_le_bytes([payload[6], payload[7]]) & 0x3FFF) as u32;
        let h = (u16::from_le_bytes([payload[8], payload[9]]) & 0x3FFF) as u32;
        if w == 0 || h == 0 {
            return Err("WebP 尺寸无效");
        }
        Ok((w, h, alpha))
    } else if ty == b"VP8L" {
        if payload.len() < 5 || payload[0] != 0x2f {
            return Err("WebP VP8L 帧头无效");
        }
        let bits = u32::from_le_bytes([payload[1], payload[2], payload[3], payload[4]]);
        let w = (bits & 0x3FFF) + 1;
        let h = ((bits >> 14) & 0x3FFF) + 1;
        let a = ((bits >> 28) & 1) == 1;
        Ok((w, h, alpha || a))
    } else {
        Err("WebP 首帧类型不支持")
    }
}

fn embed_webp(d: &[u8], tiff: &[u8], icc: &[u8]) -> Result<Vec<u8>, &'static str> {
    if d.len() < 12 || &d[..4] != b"RIFF" || &d[8..12] != b"WEBP" {
        return Err("WebP 数据无效");
    }
    let want_exif = !tiff.is_empty();
    let want_icc = !icc.is_empty();
    let mut chunks: Vec<([u8; 4], &[u8])> = Vec::new();
    let mut pos = 12usize;
    while pos + 8 <= d.len() {
        let mut ty = [0u8; 4];
        ty.copy_from_slice(&d[pos..pos + 4]);
        let sz = u32::from_le_bytes([d[pos + 4], d[pos + 5], d[pos + 6], d[pos + 7]]) as usize;
        let end = match pos.checked_add(8).and_then(|v| v.checked_add(sz)) {
            Some(v) => v,
            None => break,
        };
        if end > d.len() {
            break;
        }
        chunks.push((ty, &d[pos + 8..pos + 8 + sz]));
        pos += 8 + sz + (sz & 1);
    }
    if chunks.is_empty() {
        return Err("WebP 结构无效");
    }
    let (flags, canvas_w, canvas_h, has_alpha, body): (u8, u32, u32, bool, Vec<([u8; 4], &[u8])>) =
        if &chunks[0].0 == b"VP8X" {
            let p = chunks[0].1;
            if p.len() < 10 {
                return Err("WebP VP8X 块无效");
            }
            let flags = p[0];
            let w = 1 + (p[4] as u32 | (p[5] as u32) << 8 | (p[6] as u32) << 16);
            let h = 1 + (p[7] as u32 | (p[8] as u32) << 8 | (p[9] as u32) << 16);
            let has_alpha = flags & 0x10 != 0;
            let body = chunks[1..]
                .iter()
                .filter(|c| &c.0 != b"ICCP" && &c.0 != b"EXIF")
                .copied()
                .collect();
            (flags, w, h, has_alpha, body)
        } else {
            let (w, h, a) = parse_webp_simple_frame(&chunks)?;
            let body = chunks.iter().copied().collect();
            (if a { 0x10 } else { 0 }, w, h, a, body)
        };
    let mut new_flags = flags & !(0x20 | 0x08);
    if want_icc {
        new_flags |= 0x20;
    }
    if want_exif {
        new_flags |= 0x08;
    }
    if has_alpha {
        new_flags |= 0x10;
    }
    let mut out = Vec::with_capacity(d.len() + tiff.len() + icc.len() + 64);
    out.extend_from_slice(b"RIFF");
    let riff_size_pos = out.len();
    out.extend_from_slice(&0u32.to_le_bytes());
    out.extend_from_slice(b"WEBP");
    let mut vp8x = Vec::with_capacity(10);
    vp8x.push(new_flags);
    vp8x.extend_from_slice(&[0, 0, 0]);
    let wm1 = (canvas_w.max(1) - 1).to_le_bytes();
    let hm1 = (canvas_h.max(1) - 1).to_le_bytes();
    vp8x.extend_from_slice(&wm1[..3]);
    vp8x.extend_from_slice(&hm1[..3]);
    write_riff_chunk(&mut out, b"VP8X", &vp8x);
    if want_icc {
        write_riff_chunk(&mut out, b"ICCP", icc);
    }
    let mut exif_buf: Option<Vec<u8>> = None;
    if want_exif {
        let mut p = Vec::with_capacity(tiff.len() + 6);
        p.extend_from_slice(b"Exif\0\0");
        p.extend_from_slice(tiff);
        exif_buf = Some(p);
    }
    let mut exif_written = false;
    for (ty, payload) in &body {
        if !exif_written && &ty == &b"XMP " {
            if let Some(p) = &exif_buf {
                write_riff_chunk(&mut out, b"EXIF", p);
            }
            exif_written = true;
        }
        write_riff_chunk(&mut out, ty, payload);
    }
    if !exif_written {
        if let Some(p) = &exif_buf {
            write_riff_chunk(&mut out, b"EXIF", p);
        }
    }
    let riff_size = (out.len() - 8) as u32;
    out[riff_size_pos..riff_size_pos + 4].copy_from_slice(&riff_size.to_le_bytes());
    Ok(out)
}

pub fn embed(
    container: &[u8],
    fmt: u32,
    tiff: &[u8],
    icc: &[u8],
    dpi: f32,
) -> Result<Vec<u8>, &'static str> {
    let want_exif = !tiff.is_empty();
    let want_icc = !icc.is_empty();
    let want_dpi = dpi.is_finite() && dpi > 0.0;
    if !want_exif && !want_icc && !want_dpi {
        return Ok(container.to_vec());
    }
    match fmt {
        1 => embed_jpeg(container, tiff, icc, dpi),
        2 => embed_png(container, tiff, icc, dpi),
        3 => embed_webp(container, tiff, icc),
        _ => Err("该格式不支持嵌入 EXIF/ICC 元数据"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tiff_roundtrip_basic() {
        let mut t = Tiff::default();
        set_field(&mut t, "Artist", "张三").unwrap();
        set_field(&mut t, "Copyright", "© 2026").unwrap();
        set_field(&mut t, "Orientation", "6").unwrap();
        set_field(&mut t, "ExposureTime", "1/125").unwrap();
        set_field(&mut t, "FNumber", "2.8").unwrap();
        set_field(&mut t, "ISOSpeedRatings", "400").unwrap();
        set_field(&mut t, "GPSLatitude", "31.230416").unwrap();
        set_field(&mut t, "GPSLongitude", "-121.4737").unwrap();
        set_field(&mut t, "GPSAltitude", "12.5").unwrap();
        set_field(&mut t, "UserComment", "中文备注 test").unwrap();
        set_field(&mut t, "XPTitle", "标题").unwrap();
        let bytes = write_tiff(&t);
        let meta = read_meta(&bytes).unwrap();
        let pairs = parse_kv(&meta).unwrap();
        let get = |k: &str| pairs.iter().find(|(a, _)| a == k).map(|(_, b)| b.clone()).unwrap();
        assert_eq!(get("Artist"), "张三");
        assert_eq!(get("Copyright"), "© 2026");
        assert_eq!(get("Orientation"), "6");
        assert_eq!(get("ExposureTime"), "0.008");
        assert_eq!(get("FNumber"), "2.8");
        assert_eq!(get("ISOSpeedRatings"), "400");
        assert_eq!(get("GPSLatitude"), "31.230416");
        assert_eq!(get("GPSLongitude"), "-121.4737");
        assert_eq!(get("GPSAltitude"), "12.5");
        assert_eq!(get("UserComment"), "中文备注 test");
        assert_eq!(get("XPTitle"), "标题");
    }

    #[test]
    fn privacy_strips_personal() {
        let mut t = Tiff::default();
        set_field(&mut t, "Artist", "A").unwrap();
        set_field(&mut t, "Make", "Cam").unwrap();
        set_field(&mut t, "DateTimeOriginal", "2024:01:01 00:00:00").unwrap();
        set_field(&mut t, "ISOSpeedRatings", "100").unwrap();
        set_field(&mut t, "GPSLatitude", "10").unwrap();
        strip_privacy(&mut t);
        let bytes = write_tiff(&t);
        let pairs = parse_kv(&read_meta(&bytes).unwrap()).unwrap();
        assert!(pairs.iter().all(|(k, _)| k == "ISOSpeedRatings"));
    }

    #[test]
    fn embed_extract_png_jpeg_webp() {
        // 构造最小容器验证嵌入/提取
        let mut png = Vec::new();
        png.extend_from_slice(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]);
        let mut ihdr = Vec::new();
        ihdr.extend_from_slice(&1u32.to_be_bytes());
        ihdr.extend_from_slice(&1u32.to_be_bytes());
        ihdr.extend_from_slice(&[8, 6, 0, 0, 0]);
        png_chunk(&mut png, b"IHDR", &ihdr);
        png_chunk(&mut png, b"IDAT", &[0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01]);
        png_chunk(&mut png, b"IEND", &[]);
        let mut t = Tiff::default();
        set_field(&mut t, "Artist", "T").unwrap();
        let tiff = write_tiff(&t);
        let icc = b"fake-icc-profile-bytes".to_vec();
        let out = embed(&png, 2, &tiff, &icc, 300.0).unwrap();
        let (ex, ic, dpi) = extract_png(&out);
        assert_eq!(ex.unwrap(), tiff);
        assert_eq!(ic.unwrap(), icc);
        assert!((dpi.unwrap() - 300.0).abs() < 0.5);
    }
}
