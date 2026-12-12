// macOS-only helper for benchmark-retrieval.ts. Stdin contains only permitted synthetic
// passages in separate date partitions. Keep vectors in memory and return ranks, not text.
import Accelerate
import Darwin
import Foundation
import NaturalLanguage

struct Day: Decodable {
    let notes: [String]
    let questions: [String]
}
struct Result: Encodable {
    let revision, dimension, bytes, peakRSS: Int
    let loadMS, indexMS: Double
    let queryMS: [Double]
    let ranks: [[[Int]]]
}
func ms() -> Double { Double(DispatchTime.now().uptimeNanoseconds) / 1e6 }
func dot(_ lhs: [Float], _ rhs: [Float]) -> Float {
    var value: Float = 0
    vDSP_dotpr(lhs, 1, rhs, 1, &value, vDSP_Length(lhs.count))
    return value
}
let days = try JSONDecoder().decode([Day].self, from: FileHandle.standardInput.readDataToEndOfFile())
let started = ms()
guard let model = NLEmbedding.sentenceEmbedding(for: .simplifiedChinese) else {
    throw NSError(domain: "Chinese sentence embedding unavailable", code: 1)
}
func encode(_ text: String) throws -> [Float] {
    guard let raw = model.vector(for: text), raw.count == model.dimension else {
        throw NSError(domain: "No sentence vector", code: 2)
    }
    let values = raw.map { Float($0) }
    let length = sqrt(dot(values, values))
    guard length > 0, length.isFinite else { throw NSError(domain: "Invalid sentence vector", code: 3) }
    return values.map { $0 / length }
}
let loaded = ms()
let corpus = try days.map { try $0.notes.map(encode) }
let indexed = ms()
var elapsed: [Double] = []
let ranks = try days.enumerated().map { day, group in
    try group.questions.map { text in
        let start = ms()
        let query = try encode(text)
        let scores = corpus[day].map { dot(query, $0) }
        let indices = scores.indices.sorted { a, b in
            scores[a] == scores[b] ? a < b : scores[a] > scores[b]
        }
        elapsed.append(ms() - start)
        return Array(indices.prefix(4))
    }
}
var usage = rusage()
guard getrusage(RUSAGE_SELF, &usage) == 0 else { throw NSError(domain: "getrusage", code: 4) }
let bytes = corpus.reduce(0) { $0 + $1.count } * model.dimension * MemoryLayout<Float>.size
let output = Result(revision: model.revision, dimension: model.dimension, bytes: bytes, peakRSS: usage.ru_maxrss,
                    loadMS: loaded - started, indexMS: indexed - loaded, queryMS: elapsed, ranks: ranks)
FileHandle.standardOutput.write(try JSONEncoder().encode(output))
