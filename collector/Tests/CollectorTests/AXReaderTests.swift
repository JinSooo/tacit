import ApplicationServices
import Foundation
import Testing
@testable import Collector

@Test func screenReadSkipsSecureRolesBeforeRequestingValuesOrVisitingChildren() {
  let reader = AXReader()
  // A PID outside the usable range ensures the test cannot read a running app.
  let element = AXUIElementCreateApplication(pid_t.max)
  func walk(role: String, subrole: String?, children: [AXUIElement]) -> AXReader.Walk {
    let node = AXReader.Node(el: element, role: role, subrole: subrole, kids: children, frame: nil)
    var result = AXReader.Walk(deadline: .distantFuture)
    reader.visitFast(node, visible: nil, depth: 0, path: [], &result)
    return result
  }

  let secureSubrole = walk(role: "AXTextField", subrole: "AXSecureTextField", children: [element])
  #expect(secureSubrole.calls == 0)
  #expect(secureSubrole.elements == 0)
  let secureRole = walk(role: "AXSecureTextField", subrole: nil, children: [element])
  #expect(secureRole.calls == 0)
  #expect(secureRole.elements == 0)
  let ordinary = walk(role: "AXTextField", subrole: nil, children: [])
  #expect(ordinary.calls > 0)
}
