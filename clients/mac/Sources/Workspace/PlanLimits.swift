import Foundation

/// One stretch of time a plan is counted over, such as five hours or a week.
struct PlanWindow: Decodable, Equatable, Sendable {
    var minutes: Int?
    /// In percent.
    let used: Int
    /// In seconds since 1970.
    var resets: Double?

    var reset: Date? { resets.map { Date(timeIntervalSince1970: $0) } }
    var name: String {
        guard let minutes, minutes > 0 else { return "Plan" }
        if minutes == 10_080 { return "Week" }
        if minutes % 1440 == 0 { return minutes == 1440 ? "Day" : "\(minutes / 1440) days" }
        if minutes % 60 == 0 { return minutes == 60 ? "Hour" : "\(minutes / 60) hours" }
        return "\(minutes) min"
    }
}

/// How much of a plan is used, as the provider's own client tells it.
struct PlanLimits: Decodable, Equatable, Sendable {
    let windows: [PlanWindow]
    let reached: Bool

    /// What still holds later on: a window that has started over since says nothing any more.
    func current(at now: Date = .now) -> PlanLimits? {
        let left = windows.filter { window in window.reset.map { $0 > now } ?? true }
        guard !left.isEmpty else { return nil }
        let stillReached = reached && (left.count == windows.count || left.contains { $0.used >= 100 })
        return PlanLimits(windows: left, reached: stillReached)
    }

    /// When the plan can be used again. Every window that is full has to start over first.
    var returns: Date? {
        guard reached else { return nil }
        let full = windows.filter { $0.used >= 100 }
        let resets = full.compactMap(\.reset)
        return resets.count == full.count ? resets.max() : nil
    }
}

extension Date {
    /// Only the time for today, with the day for later.
    func clock(from now: Date = .now, in calendar: Calendar = .current) -> String {
        calendar.isDate(self, inSameDayAs: now)
            ? formatted(date: .omitted, time: .shortened)
            : formatted(.dateTime.weekday(.abbreviated).day().month(.abbreviated).hour().minute())
    }
}
