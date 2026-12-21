//! What the pixels of a WeChat screenshot add to the recognized lines: whether a line sits on a chat background or
//! inside a picture, where a short outgoing bubble was missed, and whether the open chat changed at all. Nothing here
//! keeps the picture.

use super::layout::bubble;
use crate::screen_text::logic::ScreenRect;
use std::hash::{DefaultHasher, Hasher};

// Sample through the text and one to three points above and below it, where a text bubble still has padding. The
// extra rows there avoid penalizing dense glyphs.
const PADDING: f64 = 3.0;
const INNER_PADDING: f64 = 1.0;
const COLUMNS: i32 = 9;
/// About 4% per channel for rasterization. A majority of the samples must share one color, which leaves room for
/// glyphs and bubble edges.
const COLOR_TOLERANCE: i32 = 10;
/// The window, its labels and incoming bubbles have neutral backgrounds in both appearances. Outgoing bubbles and the
/// selected row use shades of green.
const NEUTRAL_CHROMA: i32 = 16;
const GREEN_OVER_RED: i32 = 18;
const GREEN_OVER_BLUE: i32 = 8;

#[derive(Clone, Copy)]
struct Color {
    red: i32,
    green: i32,
    blue: i32,
}

impl Color {
    fn is_chat_background(self) -> bool {
        let (low, high) = (
            self.red.min(self.green).min(self.blue),
            self.red.max(self.green).max(self.blue),
        );
        high - low <= NEUTRAL_CHROMA
            || (self.green >= self.red + GREEN_OVER_RED && self.green >= self.blue + GREEN_OVER_BLUE)
    }

    fn is_outgoing_bubble(self) -> bool {
        self.green >= 110 && self.green > self.red + 55 && self.green > self.blue + 25
    }

    fn near(self, other: Self) -> bool {
        (self.red - other.red).abs() <= COLOR_TOLERANCE
            && (self.green - other.green).abs() <= COLOR_TOLERANCE
            && (self.blue - other.blue).abs() <= COLOR_TOLERANCE
    }
}

/// The open chat as it looked. `title` covers the part that names the chat.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) struct Page {
    title: u64,
    chat: u64,
    pub(super) sidebar: u64,
}

impl Page {
    pub(super) fn same_chat(self, other: Self) -> bool {
        self.title == other.title
    }

    pub(super) fn same_contents(self, other: Self) -> bool {
        self.chat == other.chat && self.same_chat(other)
    }
}

pub(super) struct Picture<'a> {
    /// Blue-green-red-alpha rows, top first. Recognized lines use the same pixels.
    bgra: &'a [u8],
    width: i32,
    height: i32,
    /// Picture pixels per logical point.
    pub(super) scale: f64,
    /// Left edge of the open chat, the bottom of its title and the top of the message input.
    pane: (i32, i32, i32),
    ground: Option<Color>,
}

impl<'a> Picture<'a> {
    pub(super) fn new(bgra: &'a [u8], (width, height): (i32, i32), scale: f64, pane: (i32, i32, i32)) -> Self {
        let mut picture = Self { bgra, width, height, scale, pane, ground: None };
        picture.ground = picture.ground();
        picture
    }

    /// The color behind most of the chat. A photo behind the chat has none.
    fn ground(&self) -> Option<Color> {
        const SIDE: i32 = 20;
        let (left, top, bottom) = self.pane;
        let at = |from: i32, to: i32, step: i32| {
            f64::from(from) + f64::from(to - from) * (f64::from(step) + 0.5) / f64::from(SIDE)
        };
        if left >= self.width || top >= bottom.min(self.height) {
            return None;
        }
        let samples: Vec<_> = (0..SIDE * SIDE)
            .map(|step| {
                let y = at(top, bottom.min(self.height), step / SIDE);
                self.color(at(left, self.width, step % SIDE), y)
            })
            .collect();
        samples.iter().copied().find(|color| {
            samples.iter().filter(|&&sample| color.near(sample)).count() > samples.len() * 3 / 10
        })
    }

    /// Sample the blank gutter next to the timestamp, where glyphs cannot hide the selection.
    pub(super) fn is_selected_row(&self, x: f64, y: f64) -> bool {
        if !(0.0..f64::from(self.width)).contains(&x) || !(0.0..f64::from(self.height)).contains(&y) {
            return false;
        }
        let pixel = self.color(x, y);
        // The Mac WeChat threshold distinguishes the highlight from neutral sidebar rows.
        pixel.green > pixel.red + 55 && pixel.green > pixel.blue + 30
    }

    /// Whether the text is part of an image someone sent, so it is neither a message nor a speaker. Over a photo
    /// behind the whole chat this cannot be told, and everything is kept.
    pub(super) fn is_image_text(&self, bounds: ScreenRect) -> bool {
        let Some(ground) = self.ground else {
            return false;
        };
        let samples = self.text_samples(bounds);
        !samples.iter().any(|&candidate| {
            (candidate.is_chat_background() || candidate.near(ground))
                && samples.iter().filter(|&&sample| candidate.near(sample)).count() > samples.len() / 2
        })
    }

    pub(super) fn has_outgoing_background(&self, bounds: ScreenRect) -> bool {
        let samples = self.text_samples(bounds);
        samples.iter().filter(|c| c.is_outgoing_bubble()).count() > samples.len() / 2
    }

    fn text_samples(&self, (left, top, right, bottom): ScreenRect) -> Vec<Color> {
        let (left, right) = (left.max(0), right.min(self.width));
        let (top, bottom) = (top.max(0), bottom.min(self.height));
        if left >= right || top >= bottom {
            return Vec::new();
        }
        let (left, width) = (f64::from(left), f64::from(right - left));
        let (top, bottom) = (f64::from(top), f64::from(bottom));
        let quarter = (bottom - top) / 4.0;
        [
            top - PADDING * self.scale,
            top - INNER_PADDING * self.scale,
            top + quarter,
            (top + bottom) / 2.0,
            bottom - quarter,
            bottom + INNER_PADDING * self.scale,
            bottom + PADDING * self.scale,
        ]
        .into_iter()
        .filter(|y| (0.0..f64::from(self.height)).contains(y))
        .flat_map(|y| {
            (0..COLUMNS).map(move |column| {
                let x = left + width * (f64::from(column) + 0.5) / f64::from(COLUMNS);
                self.color(x, y)
            })
        })
        .collect()
    }

    /// One-line outgoing bubbles without a recognized line. Reading the whole window sometimes misses a short reply.
    pub(super) fn missed_bubbles(&self, lines: &[ScreenRect]) -> Vec<ScreenRect> {
        let points = |pixels: i32| (f64::from(pixels) / self.scale) as i32;
        let (width, height) = (points(self.width), points(self.height));
        if width <= bubble::STRIP || height <= bubble::TOP {
            return Vec::new();
        }
        let origin = width - bubble::STRIP;
        let green = |x: i32, y: i32| {
            let at = |point: i32| (f64::from(point) + 0.5) * self.scale;
            (0..height).contains(&y) && self.color(at(origin + x), at(y)).is_outgoing_bubble()
        };
        // Scan the padding between the text and the avatar, then measure the bubble in the blank row near its top.
        let edge = bubble::STRIP - bubble::PADDING_FROM_RIGHT;
        let mut found = Vec::new();
        let mut y = bubble::TOP;
        while y < height {
            if !green(edge, y) {
                y += 1;
                continue;
            }
            let top = y;
            while y < height && green(edge, y) {
                y += 1;
            }
            if !(24..=48).contains(&(y - top)) {
                continue;
            }
            let row = top + 4;
            let (mut left, mut right) = (edge, edge);
            while left > 0 && green(left - 1, row) {
                left -= 1;
            }
            while right + 1 < bubble::STRIP && green(right + 1, row) {
                right += 1;
            }
            if left == 0
                || !bubble::RIGHT_MARGIN.contains(&(bubble::STRIP - right))
                || !(24..=120).contains(&(right - left))
            {
                continue;
            }
            // Only a text bubble has a tip in the middle of its right side. A rectangle of the same color is an
            // image or a control.
            let (tip, middle) = (right + 2, (top + y) / 2);
            if green(tip, row)
                || green(tip, y - 5)
                || !(middle - 2..=middle + 2).any(|y| green(tip, y))
            {
                continue;
            }
            let pixels = |point: i32| (f64::from(point) * self.scale) as i32;
            let bubble = (
                pixels(origin + left + 1),
                pixels(top + 1),
                pixels(origin + right),
                pixels(y - 1),
            );
            let touches = |line: &ScreenRect| {
                line.0 < bubble.2 && bubble.0 < line.2 && line.1 < bubble.3 && bubble.1 < line.3
            };
            if !lines.iter().any(touches) {
                found.push(bubble);
            }
        }
        found
    }

    /// A bubble on a larger ground of its own color, with the new width and height.
    pub(super) fn enlarged(
        &self,
        (left, top, right, bottom): ScreenRect,
        margin: i32,
    ) -> (Vec<u8>, i32, i32) {
        let (width, height) = (right - left + 2 * margin, bottom - top + 2 * margin);
        let ground = self.offset(left + (right - left) / 2, top + 1);
        let mut pixels = self.bgra[ground..ground + 4].repeat((width * height) as usize);
        for y in top..bottom {
            let row = ((y - top + margin) * width + margin) as usize * 4;
            let source = &self.bgra[self.offset(left, y)..self.offset(right, y)];
            pixels[row..row + source.len()].copy_from_slice(source);
        }
        (pixels, width, height)
    }

    /// The conversation list is hashed separately. Its changes matter only while the chat name is unverified.
    pub(super) fn page(&self) -> Page {
        let (left, title_bottom, bottom) = self.pane;
        let hash = |left: i32, right: i32, bottom: i32| {
            let mut hasher = DefaultHasher::new();
            for value in [self.width, self.height, left, bottom] {
                hasher.write_i32(value);
            }
            for y in 0..bottom.clamp(0, self.height) {
                hasher.write(&self.bgra[self.offset(left, y)..self.offset(right, y)]);
            }
            hasher.finish()
        };
        let left_half = left + (self.width - left) / 2;
        Page {
            // The right half also has the window buttons, which light up under the pointer.
            title: hash(left, left_half, title_bottom),
            chat: hash(left, self.width, bottom),
            sidebar: hash(0, left, bottom),
        }
    }

    fn offset(&self, x: i32, y: i32) -> usize {
        (y as usize * self.width as usize + x as usize) * 4
    }

    fn color(&self, x: f64, y: f64) -> Color {
        let offset = self.offset(x as i32, y as i32);
        Color {
            blue: self.bgra[offset].into(),
            green: self.bgra[offset + 1].into(),
            red: self.bgra[offset + 2].into(),
        }
    }
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;

    type Rgb = [u8; 3];
    const WHITE: Rgb = [255, 255, 255];
    const BLACK: Rgb = [0, 0, 0];

    /// A drawn window. Rectangles are in logical points.
    pub(in crate::wechat) struct Canvas {
        bgra: Vec<u8>,
        width: i32,
        height: i32,
        scale: f64,
    }

    impl Canvas {
        pub(in crate::wechat) fn new(width: i32, height: i32, scale: f64, ground: Rgb) -> Self {
            let pixels = |points: i32| (f64::from(points) * scale).round() as i32;
            let (width, height) = (pixels(width), pixels(height));
            let [red, green, blue] = ground;
            let bgra = [blue, green, red, 255].repeat((width * height) as usize);
            Self { bgra, width, height, scale }
        }

        fn paint(&mut self, rect: ScreenRect, color: impl Fn(i32, i32) -> Option<Rgb>) {
            let (left, top, right, bottom) = self.pixels(rect);
            for y in top..bottom {
                for x in left..right {
                    if let Some([red, green, blue]) = color(x - left, y - top) {
                        let offset = (y * self.width + x) as usize * 4;
                        self.bgra[offset..offset + 3].copy_from_slice(&[blue, green, red]);
                    }
                }
            }
        }

        pub(in crate::wechat) fn fill(&mut self, rect: ScreenRect, color: Rgb) {
            self.paint(rect, |_, _| Some(color));
        }

        /// Strokes that cover about half of the line, as dense characters do.
        pub(in crate::wechat) fn text(&mut self, rect: ScreenRect, ink: Rgb) {
            self.paint(rect, |x, y| (x % 4 < 2 || y % 5 == 0).then_some(ink));
        }

        pub(in crate::wechat) fn photo(&mut self, rect: ScreenRect) {
            self.paint(rect, |x, y| Some([(220 - x % 180) as u8, (60 + y % 120) as u8, (140 + x % 90) as u8]));
        }

        /// The outgoing bubble around a text, with the tip in the middle of its right side.
        fn outgoing(&mut self, (left, top, right, bottom): ScreenRect, color: Rgb) {
            self.fill((left, top, right, bottom), color);
            let middle = (top + bottom) / 2;
            self.fill((right, middle - 3, right + 4, middle + 3), color);
        }

        pub(in crate::wechat) fn pixels(&self, (left, top, right, bottom): ScreenRect) -> ScreenRect {
            let pixels = |points: i32| (f64::from(points) * self.scale).round() as i32;
            (pixels(left), pixels(top), pixels(right), pixels(bottom))
        }

        pub(in crate::wechat) fn picture(&self) -> Picture<'_> {
            self.chat((0, 0, self.height))
        }

        pub(in crate::wechat) fn chat(&self, pane: (i32, i32, i32)) -> Picture<'_> {
            Picture::new(&self.bgra, (self.width, self.height), self.scale, pane)
        }
    }

    #[test]
    fn text_inside_a_photo_is_told_from_text_bubbles() {
        let (light, dark) = ([237, 237, 237], [23, 23, 23]);
        for (ground, incoming, outgoing, ink) in [
            (light, WHITE, [149, 236, 105], BLACK),
            (dark, [44, 44, 44], [62, 181, 117], [220, 220, 220]),
        ] {
            for scale in [1.0, 1.25, 1.5, 2.0] {
                let mut canvas = Canvas::new(1053, 770, scale, ground);
                canvas.photo((350, 66, 562, 154));
                canvas.fill((356, 232, 546, 268), incoming);
                canvas.fill((856, 305, 983, 341), outgoing);
                let caption = (370, 104, 545, 119);
                let texts = [
                    ((304, 19, 410, 37), ink),
                    ((652, 51, 686, 66), [150, 150, 150]),
                    ((370, 242, 540, 257), ink),
                    ((870, 315, 968, 330), BLACK),
                ];
                canvas.text(caption, WHITE);
                for (rect, ink) in texts {
                    canvas.text(rect, ink);
                }
                let picture = canvas.picture();
                assert!(picture.is_image_text(canvas.pixels(caption)), "caption at {scale}");
                for (rect, _) in texts {
                    assert!(!picture.is_image_text(canvas.pixels(rect)), "{rect:?} at {scale}");
                }
            }
        }
        let canvas = Canvas::new(100, 100, 1.0, WHITE);
        assert!(canvas.picture().is_image_text((120, 10, 140, 20)));
    }

    #[test]
    fn a_chat_with_its_own_background_keeps_its_labels() {
        let label = (652, 251, 686, 266);
        let mut pink = Canvas::new(1053, 770, 1.5, [248, 200, 214]);
        pink.photo((350, 66, 562, 154));
        pink.text(label, BLACK);
        assert!(!pink.picture().is_image_text(pink.pixels(label)));
        assert!(pink.picture().is_image_text(pink.pixels((370, 104, 545, 119))));

        let mut photo = Canvas::new(1053, 770, 1.5, WHITE);
        photo.photo((300, 45, 1053, 560));
        photo.text(label, BLACK);
        let chat = photo.chat((450, 67, 840));
        assert!(!chat.is_image_text(photo.pixels(label)));
    }

    #[test]
    fn a_short_outgoing_bubble_without_a_line_is_found() {
        let (width, height) = (1000, 730);
        let right = width - *bubble::RIGHT_MARGIN.start() - 3;
        for color in [[149, 236, 105], [62, 181, 117]] {
            for scale in [1.0, 1.5, 2.0] {
                let mut canvas = Canvas::new(width, height, scale, [30, 30, 30]);
                let reply = (right - 52, 546, right, 582);
                canvas.outgoing(reply, color);
                canvas.text((right - 46, 556, right - 16, 571), BLACK);
                // Neither a wide bubble nor a green image without a tip is a missed short reply.
                canvas.outgoing((right - 300, 300, right, 336), color);
                canvas.fill((right - 60, 400, right, 436), color);

                let picture = canvas.picture();
                let found = picture.missed_bubbles(&[]);
                let [(left, top, end, bottom)] = found[..] else {
                    panic!("{} bubbles at {scale}", found.len());
                };
                let outer = canvas.pixels(reply);
                assert!(left > outer.0 && top > outer.1 && end <= outer.2 && bottom < outer.3);
                assert!(left <= outer.0 + (3.0 * scale) as i32 && end >= outer.2 - (3.0 * scale) as i32);

                let read = canvas.pixels((right - 46, 556, right - 16, 571));
                assert!(picture.missed_bubbles(&[read]).is_empty());

                let (pixels, width, height) = picture.enlarged(found[0], 40);
                assert_eq!((width, height), (end - left + 80, bottom - top + 80));
                assert_eq!(pixels.len(), (width * height * 4) as usize);
                let [red, green, blue] = color;
                assert_eq!(pixels[..4], [blue, green, red, 255]);
            }
        }
    }

    #[test]
    fn the_page_changes_with_the_chat_and_not_with_the_list_or_the_draft() {
        let mut canvas = Canvas::new(1000, 730, 1.5, WHITE);
        canvas.text((320, 20, 420, 36), BLACK);
        canvas.text((380, 200, 520, 216), BLACK);
        let page = |canvas: &Canvas| canvas.chat((450, 97, 900)).page();
        let before = page(&canvas);
        // The list of chats, the window buttons and the text being typed.
        canvas.text((100, 90, 260, 106), BLACK);
        canvas.text((380, 620, 520, 636), BLACK);
        assert!(page(&canvas).same_contents(before));
        canvas.fill((960, 4, 990, 24), [232, 17, 35]);
        assert!(page(&canvas) != before && page(&canvas).same_chat(before));

        canvas.text((380, 280, 520, 296), BLACK);
        let with_reply = page(&canvas);
        assert!(with_reply != before && with_reply.same_chat(before));
        canvas.text((320, 20, 520, 36), BLACK);
        assert!(!page(&canvas).same_chat(with_reply));
    }
}
