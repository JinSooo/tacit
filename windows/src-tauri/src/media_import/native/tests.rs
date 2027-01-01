//! No capture session, user media, OCR language pack or speech model required.
use super::super::tests::with_original;
use super::*;

#[test]
fn bitmap_decoder_reads_scaled_bgra_without_a_filename() {
    let mut png = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut png, 4, 2);
        encoder.set_color(png::ColorType::Rgb);
        encoder.set_depth(png::BitDepth::Eight);
        encoder.write_header().unwrap().write_image_data(&[255, 0, 0].repeat(8)).unwrap();
    }
    let _com = ComScope::multithreaded();
    with_original(&png, "image", "image/png", |source| {
        let (bgra, width, height) = decode_image(source, 2).unwrap();
        assert_eq!((width, height), (2, 1));
        assert_eq!(&bgra[..3], &[0, 0, 255]);
    });
}

#[test]
fn media_foundation_decodes_the_entire_mono_wave_stream() {
    let _com = ComScope::multithreaded();
    let mf = MediaFoundation::start().unwrap();
    let wav = crate::transcribe::logic::wav(&[0.25; 16000]);
    with_original(&wav, "audio", "audio/wav", |source| {
        let reader = mf.reader(&source, false).unwrap();
        assert_eq!(select_pcm(&mf, &reader).unwrap(), (1, 16000));
        let mut pcm = Vec::new();
        while let Some((_, sample)) = next(&reader, AUDIO).unwrap() {
            with_bytes(&sample, 32000, |bytes| {
                pcm.extend_from_slice(bytes);
                Ok(())
            })
            .unwrap();
        }
        assert_eq!(pcm, wav[44..]);
    });
}

#[test]
fn silent_movie_needs_no_speech_models_and_seeks_to_the_black_frame() {
    // Four 64x48 H.264 intra frames at 1 fps, white, white, white, black.
    let _com = ComScope::multithreaded();
    let mf = MediaFoundation::start().unwrap();
    let empty = tempfile::tempdir().unwrap();
    with_original(include_bytes!("../../../../../schema/fixtures/media-silent.mp4"), "video", "video/mp4", |source| {
        let mut reply = Reply::new(Kind::Video);
        audio(&mf, &source, empty.path(), &mut reply).unwrap();
        video_text(&mf, &source, &mut reply, 3200, |pixels, w, h| {
            assert_eq!((w, h), (64, 48));
            let text = if pixels[0] > 200 { "亮" } else { "暗" };
            Some(vec![RecognizedLine { text: text.into(), pass1_text: text.into(), bounds: None }])
        })
        .unwrap();
        assert_eq!(
            serde_json::to_value(&reply).unwrap(),
            serde_json::json!({
                "duration_ms": 4000, "cues": [
                    {"kind":"ocr","at_ms":0,"text":"亮","repeats_ms":[[1000,2000]]},
                    {"kind":"ocr","at_ms":3000,"text":"暗"}
                ]
            })
        );
    });
}
