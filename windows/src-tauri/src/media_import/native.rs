mod mf;

use super::{pcm::Pcm, stream, video, Kind, Original, Reply};
use crate::audio::vad::{library_path, SherpaApi, SherpaVad, SpeechSegment};
use crate::screen_text::rec_logic::RecognizedLine;
use crate::screen_text::{
    models::DIR_NAME,
    ocr::{target_size, OcrReader},
    uia::ComScope,
};
use crate::transcribe::{logic::normalize_default, sherpa::LocalModels};
use mf::MediaFoundation;
use std::path::Path;
use std::sync::Arc;
use windows::core::{Array, Result, GUID, PROPVARIANT};
use windows::Graphics::Imaging::{
    BitmapAlphaMode, BitmapDecoder, BitmapInterpolationMode, BitmapPixelFormat, BitmapTransform, ColorManagementMode,
    ExifOrientationMode,
};
use windows::Storage::Streams::IRandomAccessStream;
use windows::Win32::Foundation::E_FAIL;
use windows::Win32::Media::MediaFoundation::*;
use windows::Win32::System::WinRT::{CreateRandomAccessStreamOverStream, BSOS_DEFAULT};

const AUDIO: u32 = MF_SOURCE_READER_FIRST_AUDIO_STREAM.0 as u32;
const VIDEO: u32 = MF_SOURCE_READER_FIRST_VIDEO_STREAM.0 as u32;
const TICKS_PER_MS: u64 = 10_000;

pub(super) fn recognize(source: Arc<Original>, models: &Path, reply: &mut Reply) -> super::Result<()> {
    let _com = ComScope::multithreaded();
    if source.kind() == Kind::Image {
        return image(source, models, reply).map_err(|_| ());
    }
    let mf = MediaFoundation::start().map_err(|_| ())?;
    // Separate readers keep video seeks out of the audio clock and allow a
    // second channel to run even if the first lacks a codec or a model.
    if audio(&mf, &source, models, reply).is_err() {
        reply.failed("speech");
    }
    if reply.needs_speech {
        return Ok(());
    }
    if source.kind() == Kind::Video {
        let frames = ocr(models).and_then(|reader| {
            video_text(&mf, &source, reply, reader.max_side(), |pixels, w, h| {
                reader.recognize(pixels, w, h, |_, _| false)
            })
        });
        if frames.is_err() {
            reply.failed("ocr");
        }
    }
    Ok(())
}

fn ocr(models: &Path) -> Result<OcrReader> {
    OcrReader::with_model_dir(Some(models.join(DIR_NAME))).ok_or_else(|| E_FAIL.into())
}

fn image(source: Arc<Original>, models: &Path, reply: &mut Reply) -> Result<()> {
    let reader = ocr(models)?;
    let (pixels, width, height) = decode_image(source, reader.max_side())?;
    let lines = reader.recognize(&pixels, width, height, |_, _| false).ok_or(E_FAIL)?;
    reply.ocr(0, lines.into_iter().map(|line| line.text)).map_err(|_| E_FAIL.into())
}

fn decode_image(source: Arc<Original>, max_side: i32) -> Result<(Array<u8>, i32, i32)> {
    let input: IRandomAccessStream =
        unsafe { CreateRandomAccessStreamOverStream(&stream::open(source), BSOS_DEFAULT)? };
    let decoder = BitmapDecoder::CreateAsync(&input)?.get()?;
    let (w, h) = (decoder.PixelWidth()?, decoder.PixelHeight()?);
    if w == 0 || h == 0 || w.max(h) > 65535 || u64::from(w) * u64::from(h) > 100_000_000 {
        return Err(E_FAIL.into());
    }
    // BitmapTransform scales before applying EXIF orientation.
    let (width, height) = target_size(w as i32, h as i32, max_side);
    let transform = BitmapTransform::new()?;
    transform.SetScaledWidth(width as u32)?;
    transform.SetScaledHeight(height as u32)?;
    transform.SetInterpolationMode(BitmapInterpolationMode::Fant)?;
    let mut pixels = decoder
        .GetPixelDataTransformedAsync(
            BitmapPixelFormat::Bgra8,
            BitmapAlphaMode::Premultiplied,
            &transform,
            ExifOrientationMode::RespectExifOrientation,
            ColorManagementMode::DoNotColorManage,
        )?
        .get()?
        .DetachPixelData()?;
    if pixels.len() != (width * height * 4) as usize {
        return Err(E_FAIL.into());
    }
    // The screen OCR path expects opaque BGRA. Composite transparency over
    // white so hidden RGB in a transparent PNG never becomes visible text.
    for pixel in pixels.as_chunks_mut::<4>().0 {
        let white = 255 - pixel[3];
        for channel in &mut pixel[..3] {
            *channel = channel.saturating_add(white);
        }
        pixel[3] = 255;
    }
    let (width, height) = if decoder.OrientedPixelWidth()? == w { (width, height) } else { (height, width) };
    Ok((pixels, width, height))
}

fn duration(reader: &IMFSourceReader) -> Option<u64> {
    let value =
        unsafe { reader.GetPresentationAttribute(MF_SOURCE_READER_MEDIASOURCE.0 as u32, &MF_PD_DURATION) }.ok()?;
    let ticks = u64::try_from(&value).ok()?;
    (ticks > 0 && ticks <= i64::MAX as u64).then(|| ticks.div_ceil(TICKS_PER_MS))
}

fn select(reader: &IMFSourceReader, index: u32, format: &IMFMediaType) -> Result<IMFMediaType> {
    unsafe {
        reader.SetStreamSelection(MF_SOURCE_READER_ALL_STREAMS.0 as u32, false)?;
        reader.SetStreamSelection(index, true)?;
        reader.SetCurrentMediaType(index, None, format)?;
        reader.GetCurrentMediaType(index)
    }
}

fn next(reader: &IMFSourceReader, index: u32) -> Result<Option<(u64, IMFSample)>> {
    // A stream tick is a gap, not EOF. Bound consecutive empty notifications.
    for _ in 0..256 {
        let (mut flags, mut time, mut sample) = (0, 0, None);
        unsafe {
            reader.ReadSample(index, 0, None, Some(&mut flags), Some(&mut time), Some(&mut sample))?;
        }
        if flags & MF_SOURCE_READERF_ERROR.0 as u32 != 0 {
            return Err(E_FAIL.into());
        }
        if let Some(sample) = sample {
            return Ok(Some((time.max(0) as u64, sample)));
        }
        if flags & MF_SOURCE_READERF_ENDOFSTREAM.0 as u32 != 0 {
            return Ok(None);
        }
    }
    Err(E_FAIL.into())
}

fn with_bytes<T>(sample: &IMFSample, limit: u32, read: impl FnOnce(&[u8]) -> Result<T>) -> Result<T> {
    unsafe {
        let size = sample.GetTotalLength()?;
        if size == 0 || size > limit {
            return Err(E_FAIL.into());
        }
        let buffer = sample.ConvertToContiguousBuffer()?;
        let (mut data, mut len) = (std::ptr::null_mut(), 0);
        buffer.Lock(&mut data, None, Some(&mut len))?;
        // The slice is borrowed only while the contiguous sample is locked.
        let result = if !data.is_null() && len == size {
            read(std::slice::from_raw_parts(data, len as usize))
        } else {
            Err(E_FAIL.into())
        };
        buffer.Unlock()?;
        result
    }
}

fn audio(mf: &MediaFoundation, source: &Arc<Original>, models: &Path, reply: &mut Reply) -> Result<()> {
    let reader = mf.reader(source, false)?;
    reply.duration_ms = duration(&reader);
    if let Err(error) = unsafe { reader.GetNativeMediaType(AUDIO, 0) } {
        if source.kind() == Kind::Video && error.code() == MF_E_INVALIDSTREAMNUMBER {
            return Ok(());
        }
        return Err(error);
    }
    match source.speech_mode() {
        Some(super::original::SpeechMode::Probe) => {
            reply.needs_speech = true;
            return Ok(());
        }
        Some(super::original::SpeechMode::Disabled) => return Err(E_FAIL.into()),
        None => {}
    }
    let (channels, rate) = select_pcm(mf, &reader)?;
    let model = models.join("silero_vad.onnx");
    if !model.is_file() {
        return Err(E_FAIL.into());
    }
    let api = SherpaApi::load(&library_path()).map_err(|_| E_FAIL)?;
    let vad = SherpaVad::new(api, &model).map_err(|_| E_FAIL)?;
    let mut pcm = Pcm::new(channels, rate, vad).map_err(|_| E_FAIL)?;
    let mut local = LocalModels::new(models);
    let mut emit = |piece: SpeechSegment| {
        let mut samples = normalize_default(&piece.samples);
        if samples.len() < 8000 {
            samples.resize(8000, 0.0);
        }
        let recognition = local.fast(&samples).map_err(|_| ())?;
        reply.speech(piece.start, piece.end, &recognition.text)
    };
    while let Some((time, sample)) = next(&reader, AUDIO)? {
        if pcm_format(&unsafe { reader.GetCurrentMediaType(AUDIO)? })? != (channels, rate) {
            return Err(E_FAIL.into());
        }
        with_bytes(&sample, 4 * 1024 * 1024, |data| {
            pcm.packet(time as f64 / 10_000_000.0, data, &mut emit).map_err(|_| E_FAIL.into())
        })?;
    }
    let end = pcm.finish(&mut emit).map_err(|_| E_FAIL)?;
    if source.kind() == Kind::Audio && reply.duration_ms.is_none() {
        reply.duration_ms = Some(end);
    }
    Ok(())
}

fn select_pcm(mf: &MediaFoundation, reader: &IMFSourceReader) -> Result<(u32, u32)> {
    let format = mf.media_type()?;
    unsafe {
        format.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Audio)?;
        format.SetGUID(&MF_MT_SUBTYPE, &MFAudioFormat_PCM)?;
        format.SetUINT32(&MF_MT_AUDIO_BITS_PER_SAMPLE, 16)?;
    }
    pcm_format(&select(reader, AUDIO, &format)?)
}

fn pcm_format(media: &IMFMediaType) -> Result<(u32, u32)> {
    unsafe {
        if media.GetGUID(&MF_MT_SUBTYPE)? != MFAudioFormat_PCM || media.GetUINT32(&MF_MT_AUDIO_BITS_PER_SAMPLE)? != 16 {
            return Err(E_FAIL.into());
        }
        Ok((media.GetUINT32(&MF_MT_AUDIO_NUM_CHANNELS)?, media.GetUINT32(&MF_MT_AUDIO_SAMPLES_PER_SECOND)?))
    }
}

fn dimensions(format: &IMFMediaType) -> Result<(usize, usize)> {
    let size = unsafe { format.GetUINT64(&MF_MT_FRAME_SIZE)? };
    let (w, h) = ((size >> 32) as usize, size as u32 as usize);
    if w == 0 || h == 0 || w.max(h) > 8192 || w * h > 36_000_000 {
        return Err(E_FAIL.into());
    }
    Ok((w, h))
}

fn video_text(
    mf: &MediaFoundation,
    source: &Arc<Original>,
    reply: &mut Reply,
    max_side: i32,
    mut recognize: impl FnMut(&[u8], i32, i32) -> Option<Vec<RecognizedLine>>,
) -> Result<()> {
    let reader = mf.reader(source, true)?;
    reply.duration_ms = duration(&reader).or(reply.duration_ms);
    let native = unsafe { reader.GetNativeMediaType(VIDEO, 0)? };
    dimensions(&native)?;
    let rotation = unsafe { native.GetUINT32(&MF_MT_VIDEO_ROTATION) }.unwrap_or(0);
    let format = mf.media_type()?;
    unsafe {
        format.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)?;
        format.SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_RGB32)?;
    }
    select(&reader, VIDEO, &format)?;
    let interval = video::interval(reply.duration_ms);
    let mut seek = reply.duration_ms.is_some();
    let (mut target, mut count) = (0, 0);
    while let Some((time, sample)) = next(&reader, VIDEO)? {
        let at_ms = time / TICKS_PER_MS;
        if at_ms < target {
            continue;
        }
        if count == video::MAX_FRAMES {
            return Err(E_FAIL.into());
        }
        let current = unsafe { reader.GetCurrentMediaType(VIDEO)? };
        if unsafe { current.GetGUID(&MF_MT_SUBTYPE)? } != MFVideoFormat_RGB32 {
            return Err(E_FAIL.into());
        }
        let (width, height) = dimensions(&current)?;
        let stride =
            unsafe { current.GetUINT32(&MF_MT_DEFAULT_STRIDE) }.map(|v| v as i32).unwrap_or(-(width as i32 * 4));
        let frame = video::Frame { width, height, stride, rotation };
        let (w, h) = target_size(width as i32, height as i32, max_side);
        let (w, h) = if matches!(rotation, 90 | 270) { (h, w) } else { (w, h) };
        let pixels = with_bytes(&sample, 144 * 1024 * 1024, |data| {
            frame.bgra(data, w as usize, h as usize).map_err(|_| E_FAIL.into())
        })?;
        match recognize(&pixels, w, h) {
            Some(lines) => reply.ocr(at_ms, lines.into_iter().map(|l| l.text)).map_err(|_| E_FAIL)?,
            None => reply.failed("ocr"),
        }
        count += 1;
        target = (at_ms / interval + 1) * interval;
        if reply.duration_ms.is_some_and(|end| target >= end) {
            break;
        }
        if seek {
            // Seek may land before the requested position. Only emit the
            // actual sample's timestamp, never an invented grid time.
            let position = PROPVARIANT::from((target * TICKS_PER_MS) as i64);
            seek = unsafe { reader.SetCurrentPosition(&GUID::zeroed(), &position) }.is_ok();
        }
    }
    if count == 0 {
        return Err(E_FAIL.into());
    }
    Ok(())
}

#[cfg(test)]
mod tests;
