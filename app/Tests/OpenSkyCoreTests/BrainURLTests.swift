import Foundation
import Testing
import OpenSkyCore

@Test(arguments: ["", "local-brain", "http://localhost:8775/v1/session", "ws:/v1/session", "ws://localhost:99999"])
func brainURLRejectsInvalidWebSockets(_ value: String) {
    #expect(BrainLaunch.sessionURL(value) == nil)
}

@Test(arguments: ["ws://127.0.0.1:8775/v1/session", "ws://localhost:8775/v1/session"])
func brainURLAcceptsLoopbackWebSockets(_ value: String) {
    #expect(BrainLaunch.sessionURL(" \(value) \n")?.absoluteString == value)
}

@Test func brainURLRefusesRemoteHostsUnlessTheAdvancedSettingIsOn() {
    for v in ["wss://brain.example/v1/session", "ws://10.0.0.2:8775/v1/session", "ws://127.0.0.1.evil.example/v1/session"] {
        #expect(BrainLaunch.sessionURL(v) == nil)
        #expect(BrainLaunch.sessionURL(v, allowRemote: true)?.absoluteString == v)
    }
}

@Test func tokenIsRandomHexReachesTheChildEnvAndTheSessionURL() {
    let a = BrainLaunch.randomToken(), b = BrainLaunch.randomToken()
    #expect(a.count == 64 && a != b)
    let env = BrainLaunch.childEnvironment(base: ["OPENSKY_BRAIN_NO_AUTH": "1", "OPENSKY_ALLOW_NO_CONFIRM": "1"], keys: [:], token: a)
    #expect(env["OPENSKY_BRAIN_TOKEN"] == a && env["OPENSKY_BRAIN_NO_AUTH"] == nil && env["OPENSKY_ALLOW_NO_CONFIRM"] == nil)
    let u = BrainLaunch.authenticated(URL(string: "ws://127.0.0.1:9/v1/session")!, token: a)
    #expect(u.absoluteString == "ws://127.0.0.1:9/v1/session?token=\(a)")
    #expect(BrainLaunch.with(port: 4242, of: u).port == 4242)
}
