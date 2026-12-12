import Darwin
import Foundation

func json(_ fields: [String: Any]) throws {
  let data = try JSONSerialization.data(withJSONObject: fields, options: [.sortedKeys])
  print(String(decoding: data, as: UTF8.self))
}

func main(_ args: [String]) throws {
  let usage = Failure("seed <dir> | points <dir> | run <dir> --stop-at N [--decision commit|abort] | verify <dir> --decision commit|abort|unknown")
  guard args.count >= 2 else { throw usage }
  let root = URL(fileURLWithPath: args[1], isDirectory: true).standardizedFileURL
  switch args[0] {
  case "seed" where args.count == 2:
    try Baseline.seed(root)
  case "points" where args.count == 2:
    _ = try Fixture(root)
    let copy = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
    try FileManager.default.copyItem(at: root, to: copy)
    defer { try? FileManager.default.removeItem(at: copy) }
    var number = 0
    try Fixture(copy).run(.commit) { name in
      number += 1
      print("\(number) \(name)")
    }
  case "run":
    guard [4, 6].contains(args.count), args[2] == "--stop-at", let stop = Int(args[3]), stop > 0,
          args.count == 4 || args[4] == "--decision",
          let decision = Decision(rawValue: args.count == 4 ? "commit" : args[5]), decision != .unknown else { throw usage }
    var number = 0
    try Fixture(root).run(decision) { name in
      number += 1
      if number == stop {
        print("POWERCUT-READY \(number) \(name)")
        fflush(stdout)
        while true { pause() }
      }
    }
    print("POWERCUT-NOTREACHED")
    exit(3)
  case "verify":
    guard args.count == 4, args[2] == "--decision", let decision = Decision(rawValue: args[3]) else { throw usage }
    try json(Fixture(root).verify(decision))
  default: throw usage
  }
}

umask(0o077)
do {
  try main(Array(CommandLine.arguments.dropFirst()))
} catch {
  try? json(["ok": false, "error": String(describing: error)])
  exit(1)
}
