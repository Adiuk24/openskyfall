import CoreGraphics
import Foundation
import Testing
@testable import OpenSkyClient
@testable import OpenSkyCore

/// B2: a scroll posted to a process must move the area under the scroll
/// point, even while a text field has the focus (Safari: the address bar).
/// Runs the debug FixtureApp (FIXTURE_SCROLL=1, activated so the search field
/// is focused) and posts through the real CGEventPoster. Skipped without
/// FixtureApp built or the permission to post events.
@Suite(.serialized) struct BackgroundScrollTests {
    static let fixture = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
        .deletingLastPathComponent().appendingPathComponent(".build/debug/FixtureApp").path
    static var enabled: Bool { FileManager.default.isExecutableFile(atPath: fixture) && CGEventPoster.canPost }

    @Test(.enabled(if: BackgroundScrollTests.enabled)) func scrollMovesTheAreaUnderThePointNotTheFocusedField() async throws {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: Self.fixture)
        p.environment = ProcessInfo.processInfo.environment.merging(["FIXTURE_SCROLL": "1", "FIXTURE_ACTIVATE": "1", "FIXTURE_LOG": "1"]) { $1 }
        let err = Pipe()
        p.standardError = err
        p.standardOutput = FileHandle.nullDevice
        try p.run()
        defer { p.terminate() }
        let pid = p.processIdentifier
        var bounds: CGRect?
        for _ in 0..<60 where bounds == nil {
            try await Task.sleep(nanoseconds: 100_000_000)
            let info = (CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]]) ?? []
            if let b = info.first(where: { ($0[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == pid && ($0[kCGWindowLayer as String] as? NSNumber)?.intValue == 0 })?[kCGWindowBounds as String] as? [String: CGFloat] {
                bounds = CGRect(x: b["X"] ?? 0, y: b["Y"] ?? 0, width: b["Width"] ?? 0, height: b["Height"] ?? 0)
            }
        }
        let r = try #require(bounds)
        try await Task.sleep(nanoseconds: 500_000_000)
        let point = CGPoint(x: r.minX + 210, y: r.maxY - 70)  // inside the scroll area
        let poster = CGEventPoster()
        // What the executor posts for "scroll down".
        try poster.post(OSEvent(.mouseMove, x: point.x, y: point.y), to: .process(pid))
        try poster.post(OSEvent(.scroll, x: point.x, y: point.y, dx: 0, dy: -9), to: .process(pid))
        try await Task.sleep(nanoseconds: 700_000_000)
        p.terminate()
        let log = String(decoding: err.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
        #expect(log.contains("scrolled y="), "the area did not move; fixture log:\n\(log)")
    }
}
