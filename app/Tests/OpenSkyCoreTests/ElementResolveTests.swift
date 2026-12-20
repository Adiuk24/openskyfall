import Testing
@testable import OpenSkyCore

/// C4: a stale click is re-resolved once by role + name near the old position.
@Suite struct ElementResolveTests {
    func el(_ role: String, _ name: String, _ x: Double, _ y: Double) -> ElementSnapshot {
        ElementSnapshot(role: role, name: name, frame: [x, y, 100, 20], enabled: true, pid: 7)
    }

    @Test func movedElementIsFoundAgainWithinFortyPoints() {
        let old = el("AXTextField", "Email", 100, 200)
        let fresh = [el("AXTextField", "Email", 100, 225), el("AXTextField", "Name", 100, 200), el("AXButton", "Email", 100, 200)]
        #expect(ElementResolve.rematch(old: old, candidates: fresh)?.frame == [100, 225, 100, 20])
    }

    @Test func farOrAmbiguousOrGoneStaysStale() {
        let old = el("AXTextField", "Email", 100, 200)
        #expect(ElementResolve.rematch(old: old, candidates: [el("AXTextField", "Email", 100, 300)]) == nil)
        #expect(ElementResolve.rematch(old: old, candidates: [el("AXTextField", "Email", 100, 210), el("AXTextField", "Email", 100, 190)]) == nil)
        #expect(ElementResolve.rematch(old: old, candidates: []) == nil)
        #expect(ElementResolve.rematch(old: el("AXTextField", "", 1, 1), candidates: [el("AXTextField", "", 1, 1)]) == nil)
    }

    @Test func containingPicksTheSmallestElementUnderThePoint() {
        let big = ElementSnapshot(role: "AXGroup", name: "form", frame: [0, 0, 500, 500], enabled: true, pid: 7)
        let field = el("AXTextField", "Email", 100, 200)
        #expect(ElementResolve.containing((x: 150, y: 210), in: [big, field])?.name == "Email")
        #expect(ElementResolve.containing((x: 900, y: 900), in: [big, field]) == nil)
    }
}
