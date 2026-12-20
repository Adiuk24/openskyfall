import AppKit
import Foundation
import Testing
@testable import OpenSkyApp

/// The Private-mode app list follows apps that launch or quit.
@MainActor
struct RunningAppsFeedTests {
    @Test func listRefreshesWhenAnAppLaunches() async {
        let center = NotificationCenter()
        var apps = ["Safari"]
        let feed = RunningAppsFeed(center: center, list: { apps })
        #expect(feed.names == ["Safari"])
        apps = ["Notes", "Safari"]
        center.post(name: NSWorkspace.didLaunchApplicationNotification, object: nil)
        try? await Task.sleep(nanoseconds: 100_000_000)
        #expect(feed.names == ["Notes", "Safari"])
        #expect(feed.choices(keeping: "Gone") == ["Gone", "Notes", "Safari"])
    }
}
