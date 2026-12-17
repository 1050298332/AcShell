//! 前端 ↔ RDP 引擎的线协议。
//!
//! WebSocket 上跑两种消息：
//! - 二进制：远端画面增量（服务端 → 前端）与输入事件（前端 → 服务端）
//! - 文本：JSON 状态/尺寸通知
//!
//! 画面增量格式：`[1][x u16][y u16][w u16][h u16][RGBA…]`，坐标与尺寸均为
//! 小端序，RGBA 每像素 4 字节，行优先。

use ironrdp_input::{MouseButton, MousePosition, Operation, Scancode, WheelRotations};
use smallvec::SmallVec;

pub const KIND_IMAGE: u8 = 1;

pub const INPUT_MOVE: u8 = 1;
pub const INPUT_BUTTON: u8 = 2;
pub const INPUT_WHEEL: u8 = 3;
pub const INPUT_KEY: u8 = 4;
pub const INPUT_RESIZE: u8 = 5;
pub const INPUT_RELEASE_ALL: u8 = 6;
pub const INPUT_CTRL_ALT_DEL: u8 = 7;
/// UTF-8 文本（输入法上屏、粘贴）：`[8][utf8…]`
pub const INPUT_TEXT: u8 = 8;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Rect {
    pub x: u16,
    pub y: u16,
    pub w: u16,
    pub h: u16,
}

impl Rect {
    pub fn full(w: u16, h: u16) -> Self {
        Self { x: 0, y: 0, w, h }
    }
}

/// 把一块矩形画面编码成一条 WebSocket 二进制消息（RGBA，小端坐标）。
pub fn encode_image(rect: Rect, pixels: &[u32], frame_width: u16) -> Vec<u8> {
    let stride = usize::from(frame_width);
    let mut out = Vec::with_capacity(9 + usize::from(rect.w) * usize::from(rect.h) * 4);
    out.push(KIND_IMAGE);
    out.extend_from_slice(&rect.x.to_le_bytes());
    out.extend_from_slice(&rect.y.to_le_bytes());
    out.extend_from_slice(&rect.w.to_le_bytes());
    out.extend_from_slice(&rect.h.to_le_bytes());

    for y in rect.y..rect.y + rect.h {
        let start = usize::from(y) * stride + usize::from(rect.x);
        let end = start + usize::from(rect.w);
        for &pixel in &pixels[start..end] {
            // IronRDP 给的是 0x00RRGGBB
            out.push((pixel >> 16) as u8);
            out.push((pixel >> 8) as u8);
            out.push(pixel as u8);
            out.push(0xFF);
        }
    }
    out
}

/// 前后帧对比，只输出变化区域。同一行里的稀疏改动会合并成一条横向矩形，
/// 连续变化的行合并成一条纵向矩形；矩形过多时退化为一个整体包围盒。
#[derive(Default)]
pub struct FrameDiff {
    width: u16,
    height: u16,
    prev: Vec<u32>,
}

impl FrameDiff {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn diff(&mut self, pixels: &[u32], width: u16, height: u16) -> Vec<Rect> {
        if self.prev.len() != pixels.len() || self.width != width || self.height != height {
            self.width = width;
            self.height = height;
            self.prev.clear();
            self.prev.extend_from_slice(pixels);
            return vec![Rect::full(width, height)];
        }

        let stride = usize::from(width);
        let mut rects = Vec::new();
        let mut run_start: Option<u16> = None;
        let mut run_bounds: Option<(u16, u16)> = None; // (x_min, x_max)

        for y in 0..u16::try_from(pixels.len() / stride).unwrap_or(height) {
            let row_start = usize::from(y) * stride;
            let mut x_min = u16::MAX;
            let mut x_max = 0u16;

            for x in 0..width {
                let idx = row_start + usize::from(x);
                if self.prev[idx] != pixels[idx] {
                    x_min = x_min.min(x);
                    x_max = x;
                }
            }

            if x_min <= x_max {
                run_start.get_or_insert(y);
                run_bounds = Some(match run_bounds {
                    Some((min, max)) => (min.min(x_min), max.max(x_max)),
                    None => (x_min, x_max),
                });
            } else if let (Some(start), Some((min, max))) = (run_start.take(), run_bounds.take()) {
                rects.push(Rect {
                    x: min,
                    y: start,
                    w: max - min + 1,
                    h: y - start,
                });
            }
        }

        if let (Some(start), Some((min, max))) = (run_start, run_bounds) {
            let rows = u16::try_from(pixels.len() / stride).unwrap_or(height);
            rects.push(Rect {
                x: min,
                y: start,
                w: max - min + 1,
                h: rows - start,
            });
        }

        // 行间隔造成的碎片太多时，合并成一个包围盒，避免消息风暴
        if rects.len() > 24 {
            let x = rects.iter().map(|r| r.x).min().unwrap_or(0);
            let y = rects.iter().map(|r| r.y).min().unwrap_or(0);
            let right = rects.iter().map(|r| r.x + r.w).max().unwrap_or(width);
            let bottom = rects.iter().map(|r| r.y + r.h).max().unwrap_or(height);
            rects = vec![Rect {
                x,
                y,
                w: right - x,
                h: bottom - y,
            }];
        }

        self.prev.clear();
        self.prev.extend_from_slice(pixels);
        rects
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Input {
    Move { x: u16, y: u16 },
    Button { button: u8, pressed: bool, x: u16, y: u16 },
    Wheel { delta: i16, horizontal: bool, x: u16, y: u16 },
    Key { scancode: u16, pressed: bool },
    Resize { width: u16, height: u16 },
    ReleaseAll,
    CtrlAltDel,
    Text(String),
}

fn take_u16(data: &[u8], at: &mut usize) -> Option<u16> {
    let bytes = data.get(*at..*at + 2)?;
    *at += 2;
    Some(u16::from_le_bytes([bytes[0], bytes[1]]))
}

pub fn parse_input(data: &[u8]) -> Option<Input> {
    let kind = *data.first()?;
    let mut at = 1;
    match kind {
        INPUT_MOVE => {
            let x = take_u16(data, &mut at)?;
            let y = take_u16(data, &mut at)?;
            Some(Input::Move { x, y })
        }
        INPUT_BUTTON => {
            let button = *data.get(at)?;
            at += 1;
            let pressed = *data.get(at)? != 0;
            at += 1;
            let x = take_u16(data, &mut at)?;
            let y = take_u16(data, &mut at)?;
            Some(Input::Button {
                button,
                pressed,
                x,
                y,
            })
        }
        INPUT_WHEEL => {
            let units = take_u16(data, &mut at)? as i16;
            let horizontal = *data.get(at)? != 0;
            at += 1;
            let x = take_u16(data, &mut at)?;
            let y = take_u16(data, &mut at)?;
            Some(Input::Wheel {
                delta: units,
                horizontal,
                x,
                y,
            })
        }
        INPUT_KEY => {
            let scancode = take_u16(data, &mut at)?;
            let pressed = *data.get(at)? != 0;
            Some(Input::Key { scancode, pressed })
        }
        INPUT_RESIZE => {
            let width = take_u16(data, &mut at)?;
            let height = take_u16(data, &mut at)?;
            Some(Input::Resize { width, height })
        }
        INPUT_RELEASE_ALL => Some(Input::ReleaseAll),
        INPUT_CTRL_ALT_DEL => Some(Input::CtrlAltDel),
        INPUT_TEXT => {
            let text = std::str::from_utf8(&data[at..]).ok()?;
            Some(Input::Text(text.to_string()))
        }
        _ => None,
    }
}

/// 把一次输入翻译成数据库操作；不需要发往远端的输入返回空。
pub fn operations(input: Input) -> Option<SmallVec<[Operation; 2]>> {
    let mut ops: SmallVec<[Operation; 2]> = SmallVec::new();
    match input {
        Input::Move { x, y } => ops.push(Operation::MouseMove(MousePosition { x, y })),
        Input::Button {
            button,
            pressed,
            x,
            y,
        } => {
            ops.push(Operation::MouseMove(MousePosition { x, y }));
            let button = MouseButton::from_web_button(button)?;
            if pressed {
                ops.push(Operation::MouseButtonPressed(button));
            } else {
                ops.push(Operation::MouseButtonReleased(button));
            }
        }
        Input::Wheel { delta, horizontal, x, y } => {
            ops.push(Operation::MouseMove(MousePosition { x, y }));
            ops.push(Operation::WheelRotations(WheelRotations {
                is_vertical: !horizontal,
                rotation_units: delta,
            }));
        }
        Input::Key { scancode, pressed } => {
            let scan = Scancode::from_u16(scancode);
            if pressed {
                ops.push(Operation::KeyPressed(scan));
            } else {
                ops.push(Operation::KeyReleased(scan));
            }
        }
        Input::Resize { .. } | Input::ReleaseAll | Input::CtrlAltDel | Input::Text(_) => {
            return None
        }
    }
    Some(ops)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pixels(w: u16, h: u16, fill: u32) -> Vec<u32> {
        vec![fill; usize::from(w) * usize::from(h)]
    }

    #[test]
    fn first_frame_is_full() {
        let mut diff = FrameDiff::new();
        let px = pixels(8, 4, 0x112233);
        assert_eq!(diff.diff(&px, 8, 4), vec![Rect::full(8, 4)]);
    }

    #[test]
    fn identical_frame_is_empty() {
        let mut diff = FrameDiff::new();
        let px = pixels(8, 4, 0x112233);
        let _ = diff.diff(&px, 8, 4);
        assert!(diff.diff(&px, 8, 4).is_empty());
    }

    #[test]
    fn single_pixel_is_tight() {
        let mut diff = FrameDiff::new();
        let mut px = pixels(8, 4, 0x0);
        let _ = diff.diff(&px, 8, 4);
        px[8 * 2 + 5] = 0xFFFFFF;
        assert_eq!(
            diff.diff(&px, 8, 4),
            vec![Rect {
                x: 5,
                y: 2,
                w: 1,
                h: 1
            }]
        );
    }

    #[test]
    fn disjoint_bands_stay_separate() {
        let mut diff = FrameDiff::new();
        let mut px = pixels(10, 6, 0x0);
        let _ = diff.diff(&px, 10, 6);
        px[0] = 1;
        px[10 * 5] = 1;
        let rects = diff.diff(&px, 10, 6);
        assert_eq!(rects.len(), 2, "{rects:?}");
        assert_eq!(rects[0].y, 0);
        assert_eq!(rects[1].y, 5);
    }

    #[test]
    fn encode_image_writes_rgba() {
        let px = vec![0x00112233u32, 0x00010203];
        let msg = encode_image(
            Rect {
                x: 0,
                y: 0,
                w: 2,
                h: 1,
            },
            &px,
            2,
        );
        assert_eq!(msg[0], KIND_IMAGE);
        assert_eq!(&msg[1..5], &[0, 0, 0, 0]);
        assert_eq!(&msg[5..9], &[2, 0, 1, 0]);
        assert_eq!(&msg[9..], &[0x11, 0x22, 0x33, 0xFF, 0x01, 0x02, 0x03, 0xFF]);
    }

    #[test]
    fn parse_move_and_key() {
        let mut msg = vec![INPUT_MOVE];
        msg.extend_from_slice(&7u16.to_le_bytes());
        msg.extend_from_slice(&9u16.to_le_bytes());
        assert_eq!(parse_input(&msg), Some(Input::Move { x: 7, y: 9 }));

        let mut key = vec![INPUT_KEY];
        key.extend_from_slice(&0xE048u16.to_le_bytes());
        key.push(1);
        assert_eq!(
            parse_input(&key),
            Some(Input::Key {
                scancode: 0xE048,
                pressed: true
            })
        );
    }

    #[test]
    fn parse_utf8_text() {
        let mut msg = vec![INPUT_TEXT];
        msg.extend_from_slice("艾壳".as_bytes());
        assert_eq!(parse_input(&msg), Some(Input::Text("艾壳".into())));
        assert_eq!(parse_input(&[INPUT_TEXT, 0xFF]), None);
    }
}
