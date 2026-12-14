import AppKit
import Vision

// Four layouts of the same fictional window. A line must keep case, punctuation and word spacing.
let lines = [
    "明天上午把两份样稿送到展厅。", "旧版地图已经归档。", "周五下午三点核对材料。", "新样品使用铜绿色封面。",
    "Quartz Build 174", "Read the Atlas draft before noon.", "Cache key O0I1l", "Retry after 15 seconds.",
    "Atlas API v2.14 返回 204", "分支 feature/river-7 已合并", "导出 notes_03.json", "预览地址 localhost:5173",
]
let width = 510, rowHeight = 26, margin = 8, height = 2 * margin + rowHeight * lines.count

func fixture(scale: Int, dark: Bool) -> CGImage {
    let bitmap = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: width * scale, pixelsHigh: height * scale,
                                  bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
                                  colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
    NSGraphicsContext.saveGraphicsState()
    defer { NSGraphicsContext.restoreGraphicsState() }
    let graphics = NSGraphicsContext(bitmapImageRep: bitmap)!
    NSGraphicsContext.current = graphics
    graphics.cgContext.scaleBy(x: CGFloat(scale), y: CGFloat(scale))
    (dark ? NSColor.black : NSColor.white).setFill()
    NSBezierPath(rect: NSRect(x: 0, y: 0, width: width, height: height)).fill()
    for (i, text) in lines.enumerated() {
        let point = NSPoint(x: 14, y: height - margin - (i + 1) * rowHeight + 4)
        (text as NSString).draw(at: point, withAttributes: [.font: NSFont.systemFont(ofSize: 14),
            .foregroundColor: dark ? NSColor.white : NSColor.black])
    }
    graphics.flushGraphics()
    return bitmap.cgImage!
}

for scale in [1, 2] {
    for dark in [false, true] {
        let image = fixture(scale: scale, dark: dark)
        for correction in [true, false] {
            let request = VNRecognizeTextRequest()
            request.recognitionLevel = .accurate
            request.recognitionLanguages = ["zh-Hans", "en-US"]
            request.usesLanguageCorrection = correction
            try VNImageRequestHandler(cgImage: image).perform([request])
            var seen = [[String]](repeating: [], count: lines.count)
            var outside = 0
            for observation in request.results ?? [] {
                guard let best = observation.topCandidates(1).first, best.confidence >= 0.3 else { continue }
                let y = (1 - observation.boundingBox.midY) * CGFloat(height)
                let i = Int(floor((y - CGFloat(margin)) / CGFloat(rowHeight)))
                if lines.indices.contains(i) { seen[i].append(best.string) }
                else { outside += 1 }
            }
            let exact = stride(from: 0, to: lines.count, by: 4).map { first in
                (first..<first+4).filter { seen[$0] == [lines[$0]] }.count
            }
            print("scale=\(scale) dark=\(dark) correction=\(correction) exact_zh_en_mixed=\(exact) outside=\(outside)")
        }
    }
}
