import Foundation
import Testing
@testable import OpenSkyCore

@Suite struct BrainLaunchTests {
    static let fake = "sk-or-v1-" + String(repeating: "x", count: 16)  // synthetic, built at runtime
    @Test func providerSpecUsesModelOrDefault() {
        #expect(BrainLaunch.spec(provider: "OpenRouter", model: "google/gemini-3.1-flash-lite") == "openrouter:google/gemini-3.1-flash-lite")
        #expect(BrainLaunch.spec(provider: "Anthropic", model: "  ") == "anthropic:claude-haiku-5-5")
        #expect(BrainLaunch.spec(provider: "Local", model: "llava") == "ollama:llava")
        #expect(BrainLaunch.spec(provider: "Demo", model: "") == "fake:demo")
        #expect(BrainLaunch.spec(provider: "openai", model: "gpt-6-luna") == "openai:gpt-6-luna")
        #expect(BrainLaunch.keyAccounts == ["OPENROUTER_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY",
                                            "DEEPSEEK_API_KEY"])
        #expect(BrainLaunch.spec(provider: "DeepSeek", model: "") == "deepseek:deepseek-flash")
        #expect(BrainLaunch.provider(named: "Demo").keyAccount == nil)
    }

    @Test func brainGetsTheSelectedProvidersKeyNotEveryKey() {
        #expect(BrainLaunch.brainKeyAccounts(provider: "OpenRouter", liveProvider: "gemini-live:gemini-4-live")
            == ["OPENROUTER_API_KEY", "GEMINI_API_KEY", "OPENAI_API_KEY"])
        #expect(BrainLaunch.brainKeyAccounts(provider: "Anthropic", liveProvider: "openai-realtime:gpt-realtime")
            == ["ANTHROPIC_API_KEY", "OPENAI_API_KEY"])
        #expect(BrainLaunch.brainKeyAccounts(provider: "Demo", liveProvider: "gemini-live:x") == ["GEMINI_API_KEY", "OPENAI_API_KEY"])
        #expect(!BrainLaunch.brainKeyAccounts(provider: "OpenAI", liveProvider: "openai:x").contains("OPENROUTER_API_KEY"))
    }

    @Test func childEnvironmentCarriesKeysAndOnlyTheirNames() {
        let env = BrainLaunch.childEnvironment(base: ["PATH": "/usr/bin", "OPENAI_API_KEY": "inherited"],
                                               keys: ["OPENROUTER_API_KEY": Self.fake, "OPENAI_API_KEY": ""])
        #expect(env["OPENROUTER_API_KEY"] == Self.fake)
        #expect(env["OPENAI_API_KEY"] == "inherited")  // an empty Keychain value never blanks the environment
        #expect(env["OPENSKY_APP_KEYS"] == "OPENROUTER_API_KEY")
        #expect(env["OPENSKY_EXIT_WITH_APP"] == "1" && env["PATH"] == "/usr/bin")
        #expect(BrainLaunch.childEnvironment(base: [:], keys: [:])["OPENSKY_APP_KEYS"] == "")
    }

    @Test func keyFingerprintChangesWithTheKey() {
        let a = BrainLaunch.fingerprint(["OPENROUTER_API_KEY": "one"])
        #expect(a == BrainLaunch.fingerprint(["OPENROUTER_API_KEY": "one", "OPENAI_API_KEY": ""]))
        #expect(a != BrainLaunch.fingerprint(["OPENROUTER_API_KEY": "two"]))
        #expect(a != BrainLaunch.fingerprint([:]))
    }

    @Test func externalBrainNoteSaysKeysStayInTheApp() {
        let n = BrainLaunch.externalBrainNote(brainURL: "ws://127.0.0.1:8775/v1/session", provider: "OpenRouter", keySaved: true)
        #expect(n.contains("already running") && n.contains("started outside the app") && n.contains("OPENROUTER_API_KEY"))
        #expect(!BrainLaunch.externalBrainNote(brainURL: "u", provider: "OpenRouter", keySaved: false).contains("outside the app"))
        #expect(!BrainLaunch.externalBrainNote(brainURL: "u", provider: "Demo", keySaved: true).contains("key"))
    }

    @Test func redactScrubsKeysAndTokenShapes() {
        let key = "plain-synthetic-value-42"
        let t = BrainLaunch.redact("bad \(key) Bearer abcdef123456 sk-or-v1-abcdef123 ?key=AIzaXYZ&alt=sse", secrets: [key, "short"])
        #expect(!t.contains(key) && !t.contains("abcdef123456") && !t.contains("sk-or") && !t.contains("AIzaXYZ"))
        #expect(t.contains("Bearer [redacted]") && t.contains("alt=sse") && t.hasPrefix("bad "))
    }

    @Test func demoModelAlwaysGetsADryRun() {
        // Demo picked with Drive allowed: the scripted click and typing must stay a dry run
        // (or Guide, which never acts and refuses those lines in the executor).
        for requested in InputMode.allCases {
            for consent in [false, true] {
                #expect(BrainLaunch.effectiveMode(requested: requested, provider: "Demo", driveConsent: consent)
                        == (requested == .guide ? .guide : .dryRun))
            }
        }
        #expect(BrainLaunch.provider(named: "Demo").scripted)
        #expect(BrainLaunch.providers.filter(\.scripted).map(\.name) == ["Demo"])
        // Real models keep the requested mode; Drive still needs consent.
        #expect(BrainLaunch.effectiveMode(requested: .drive, provider: "OpenAI", driveConsent: true) == .drive)
        #expect(BrainLaunch.effectiveMode(requested: .drive, provider: "OpenAI", driveConsent: false) == .background)
        #expect(BrainLaunch.effectiveMode(requested: .background, provider: "Local", driveConsent: false) == .background)
        #expect(BrainLaunch.effectiveMode(requested: .dryRun, provider: "Gemini", driveConsent: true) == .dryRun)
    }

    @Test func onlyLocalURLsAreStarted() {
        let a = BrainLaunch.localEndpoint("ws://127.0.0.1:8775/v1/session")
        #expect(a?.host == "127.0.0.1" && a?.port == 8775)
        let b = BrainLaunch.localEndpoint("ws://localhost:9000/v1/session")
        #expect(b?.host == "127.0.0.1" && b?.port == 9000)
        #expect(BrainLaunch.localEndpoint("ws://localhost/v1/session")!.port == 8775)
        #expect(BrainLaunch.localEndpoint("wss://brain.example.com/v1/session") == nil)
        #expect(BrainLaunch.localEndpoint("not a url") == nil)
    }

    let app = "/src/opensky/app/build/OpenSky.app"

    func command(_ install: BrainLaunch.Install?, files: Set<String>, env: [String: String] = [:],
                 extra: [String] = []) throws -> BrainLaunch.Command {
        try BrainLaunch.command(install: install, bundlePath: app, host: "127.0.0.1", port: 8775,
                                providerSpec: "fake:demo", extraArguments: extra, env: env, exists: { files.contains($0) })
    }

    @Test func findsTheBrainBesideTheBinaryThenEnvThenTheRepo() throws {
        #expect(BrainLaunch.rootNextTo(bundlePath: app) == "/src/opensky")
        let beside = app + "/Contents/MacOS/opensky-brain"
        let args = ["serve", "--host", "127.0.0.1", "--port", "8775", "--provider", "fake:demo"]
        // Beside the binary wins over the env var and the repo.
        let b = try command(nil, files: [beside, "/e/brain", "/src/opensky/brain/dist/opensky-brain"], env: ["OPENSKY_BRAIN_BIN": "/e/brain"])
        #expect(b.executable == beside && b.bundled && b.arguments == args)
        let e = try command(nil, files: ["/e/brain", "/src/opensky/brain/dist/opensky-brain"], env: ["OPENSKY_BRAIN_BIN": "/e/brain"])
        #expect(e.executable == "/e/brain" && !e.bundled)
        let r = try command(nil, files: ["/src/opensky/brain/dist/opensky-brain"])
        #expect(r.executable == "/src/opensky/brain/dist/opensky-brain" && r.arguments == args)
        let i = try command(.init(root: "/x"), files: ["/x/brain/dist/opensky-brain"])
        #expect(i.executable == "/x/brain/dist/opensky-brain")
        #expect(throws: BrainLaunch.LaunchError.notInstalled) { try command(nil, files: []) }
    }

    @Test func freeIsTheFirstKeylessProviderAndNamesWhoGetsData() {
        let f = BrainLaunch.providers[0]
        #expect(f.name == "Free" && f.keyAccount == nil && BrainLaunch.spec(provider: "Free", model: "") == "free:auto")
        #expect(Disclosure.recipients(provider: "Free", liveProvider: nil, openAIKey: false)
            == ["free public AI services (Kilo, LLM7, Pollinations)"])
    }

    @Test func thePortIsOneConstantThatAvoidsFreefall() {
        #expect(BrainLaunch.defaultPort == 8775)
        #expect(OpenSky.defaultBrainURL == "ws://127.0.0.1:8775/v1/session")
    }

    @Test func theBrainGetsTheVoiceArgumentsToo() throws {
        let beside = app + "/Contents/MacOS/opensky-brain"
        let cmd = try command(nil, files: [beside], extra: BrainLaunch.Voice(local: true, language: "es").serveArguments)
        #expect(cmd.bundled && cmd.arguments.first == "serve")
        #expect(Array(cmd.arguments.suffix(4)) == ["--stt", "whisper-local", "--stt-language", "es"])
    }

    @Test func voiceSettingsBecomeServeArguments() throws {
        #expect(BrainLaunch.Voice().serveArguments == [])
        #expect(BrainLaunch.Voice(local: true).serveArguments == ["--stt", "whisper-local"])
        #expect(BrainLaunch.Voice(local: true, language: "es").serveArguments
            == ["--stt", "whisper-local", "--stt-language", "es"])
        #expect(BrainLaunch.Voice(language: "ja").serveArguments == ["--stt-language", "ja"])
        // A stored value that is not a known code never reaches the command line.
        #expect(BrainLaunch.Voice(language: "--provider").serveArguments == [])
        #expect(BrainLaunch.Voice(language: "xx").serveArguments == [])
        #expect(BrainLaunch.Voice.localURL.hasPrefix("http://127.0.0.1:"))
        let codes = BrainLaunch.Voice.languages.map(\.code)
        for c in ["es", "fr", "de", "pt", "ar", "hi", "zh", "ja", "ko", "ru"] { #expect(codes.contains(c)) }
        let cmd = try command(.init(root: "/x"), files: ["/x/brain/dist/opensky-brain"],
                              extra: BrainLaunch.Voice(local: true, language: "fr").serveArguments)
        #expect(Array(cmd.arguments.suffix(4)) == ["--stt", "whisper-local", "--stt-language", "fr"])
    }

    @Test func disclosureSaysVoiceStaysLocalOnlyWhenTheBrainReportsIt() throws {
        // Only the connected brain's report counts: not the setting, not our launch flags.
        #expect(BrainLaunch.Voice.staysLocal(brainReported: true))
        #expect(!BrainLaunch.Voice.staysLocal(brainReported: false))
        #expect(!BrainLaunch.Voice.staysLocal(brainReported: nil))  // not connected yet, or an older brain
        // session.created carries it; older brains leave it out.
        let new = try JSONDecoder().decode(SessionCreated.self, from: Data(#"{"session":"s","brain":"b","voice_local":true}"#.utf8))
        #expect(BrainLaunch.Voice.staysLocal(brainReported: new.voice_local))
        let old = try JSONDecoder().decode(SessionCreated.self, from: Data(#"{"session":"s","brain":"b"}"#.utf8))
        #expect(old.voice_local == nil && !BrainLaunch.Voice.staysLocal(brainReported: old.voice_local))

    }

    @Test func passesTheSpeechToTextChoice() throws {
        let c = try command(.init(root: "/x"), files: ["/x/brain/dist/opensky-brain"],
                            extra: BrainLaunch.Voice(local: true, model: LocalSpeechModel.all[0].id).serveArguments)
        #expect(Array(c.arguments.suffix(4)) == ["--provider", "fake:demo", "--stt", "parakeet:v3"])
    }

    @Test func explainsCommonFailuresInPlainWords() {
        #expect(BrainLaunch.explain(logTail: "error: EADDRINUSE", port: 8775).hasPrefix("Port 8775 is taken"))
        #expect(BrainLaunch.explain(logTail: "error: port 8775 is already in use.", port: 8775).hasPrefix("Port 8775 is taken"))
        #expect(BrainLaunch.explain(logTail: "PermissionError: ~/.opensky must be private (0700)", port: 1).contains("chmod 700"))
        #expect(BrainLaunch.explain(logTail: "boom\nValueError: bad provider\n\n", port: 1) == "The brain stopped: ValueError: bad provider")
        #expect(BrainLaunch.explain(logTail: "", port: 1).contains("brain.log"))
    }
}
