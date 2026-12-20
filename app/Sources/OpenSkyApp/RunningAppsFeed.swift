import AppKit
import Combine

/// The Private-mode app list, kept current: it re-reads whenever an app
/// launches or quits (not a snapshot from when the window opened).
@MainActor
final class RunningAppsFeed: ObservableObject {
    @Published private(set) var names: [String] = []
    private var bag: [NSObjectProtocol] = []
    private let list: () -> [String]
    private let center: NotificationCenter

    init(center: NotificationCenter = NSWorkspace.shared.notificationCenter, list: @escaping () -> [String] = AppState.shareableApps) {
        self.list = list
        self.center = center
        names = list()
        for n in [NSWorkspace.didLaunchApplicationNotification, NSWorkspace.didTerminateApplicationNotification] {
            bag.append(center.addObserver(forName: n, object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { self?.refresh() }
            })
        }
    }

    deinit { bag.forEach { center.removeObserver($0) } }

    func refresh() { names = list() }

    /// The names, keeping the saved one listed.
    func choices(keeping saved: String) -> [String] {
        !saved.isEmpty && !names.contains(saved) ? [saved] + names : names
    }
}
