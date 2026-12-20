import Foundation
import Testing
@testable import OpenSkyClient
@testable import OpenSkyCore
@testable import OpenSkyApp

/// D5: saving a key restarts the brain; the app must be connected again within
/// a few seconds. Needs brain/dist/opensky-brain; brain port 8782 only.
@MainActor
struct KeySaveRestartTests {
    nonisolated static let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
        .deletingLastPathComponent().deletingLastPathComponent().path
    nonisolated static var hasBrain: Bool { FileManager.default.isExecutableFile(atPath: root + "/brain/dist/opensky-brain") }

    func wait(_ s: TimeInterval, until ok: () -> Bool) async {
        let end = Date().addingTimeInterval(s)
        while !ok(), Date() < end { try? await Task.sleep(nanoseconds: 50_000_000) }
    }

    @Test(.enabled(if: KeySaveRestartTests.hasBrain)) func savingAKeyBringsTheBrainBackWithinSeconds() async {
        let state = onboardingState()
        state.autoStartBrain = true
        state.quietSessions = true
        state.brainURL = "ws://127.0.0.1:8782/v1/session"
        state.brain.install = BrainLaunch.Install(root: KeySaveRestartTests.root)
        state.brain.baseEnvironment = ProcessInfo.processInfo.environment.filter { !$0.key.hasSuffix("_API_KEY") }
        state.brain.logURL = FileManager.default.temporaryDirectory.appendingPathComponent("opensky-keysave-\(UUID().uuidString).log")
        state.brainKeys = { _ in ["OPENAI_API_KEY": "sk-synthetic"] }
        state.connect()
        await wait(15) { state.status == .connected }
        #expect(state.status == .connected)
        let first = state.brain.process?.processIdentifier
        let t0 = Date()
        state.keySaved(account: "OPENAI_API_KEY")
        await wait(2) { state.brain.process?.processIdentifier != first }  // restart began
        await wait(20) { state.brain.process?.processIdentifier != first && state.status == .connected }
        let took = Date().timeIntervalSince(t0)
        let ok = state.status == .connected
        state.session?.close()
        state.brain.stop()
        #expect(ok && took < 6, "status \(state.status), \(took) s")
    }
}
