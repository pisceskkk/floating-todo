import Foundation

enum WidgetLoadStatus: Equatable {
    case ok
    case uninitialized
    case error(String)
}

struct WidgetTaskItem: Identifiable, Hashable {
    let id: String
    let title: String
    let time: String?
    let completed: Bool
    let kind: String
    let day: String?
    let projectName: String?
    let projectColor: String?
    let streak: Int
}

struct WidgetSnapshotData {
    let status: WidgetLoadStatus
    let timeZoneId: String
    let today: String
    let incompleteCount: Int
    let completedCount: Int
    let todayTasks: [WidgetTaskItem]
    let recentTasks: [WidgetTaskItem]
    let dailyTasks: [WidgetTaskItem]

    static func uninitialized(today: String, timeZoneId: String = TodoWidgetDate.defaultTimeZoneId) -> WidgetSnapshotData {
        WidgetSnapshotData(
            status: .uninitialized,
            timeZoneId: timeZoneId,
            today: today,
            incompleteCount: 0,
            completedCount: 0,
            todayTasks: [],
            recentTasks: [],
            dailyTasks: []
        )
    }

    static func failed(_ message: String, today: String, timeZoneId: String = TodoWidgetDate.defaultTimeZoneId) -> WidgetSnapshotData {
        WidgetSnapshotData(
            status: .error(message),
            timeZoneId: timeZoneId,
            today: today,
            incompleteCount: 0,
            completedCount: 0,
            todayTasks: [],
            recentTasks: [],
            dailyTasks: []
        )
    }
}

struct RawRevision {
    let revisionId: String
    let entityType: String
    let entityId: String
    let parentRevisionIds: [String]
    let deviceId: String
    let modifiedAt: Int64
    let logicalCounter: Int64
    let deleted: Bool
    let payload: [String: Any]

    var entityKey: String { "\(entityType):\(entityId)" }

    init?(dict: [String: Any]) {
        guard
            let revisionId = dict["revisionId"] as? String,
            let entityType = dict["entityType"] as? String,
            let entityId = dict["entityId"] as? String,
            let parentRevisionIds = dict["parentRevisionIds"] as? [String],
            let deviceId = dict["deviceId"] as? String,
            let modifiedAt = (dict["modifiedAt"] as? NSNumber)?.int64Value,
            let logicalCounter = (dict["logicalCounter"] as? NSNumber)?.int64Value,
            let deleted = dict["deleted"] as? Bool,
            let payload = dict["payload"] as? [String: Any]
        else {
            return nil
        }
        self.revisionId = revisionId
        self.entityType = entityType
        self.entityId = entityId
        self.parentRevisionIds = parentRevisionIds
        self.deviceId = deviceId
        self.modifiedAt = modifiedAt
        self.logicalCounter = logicalCounter
        self.deleted = deleted
        self.payload = payload
    }
}

/// Pure CRDT revision graph & snapshot projector matching JS `sync-model.js` and Rust `widget_core`.
enum TodoWidgetProjector {
    private static let dayKeys = ["today", "tomorrow", "dayAfterTomorrow"]

    static func documentTimeZone(_ doc: [String: Any]) -> String {
        if let sync = doc["sync"] as? [String: Any],
           let tz = sync["timeZone"] as? String {
            let trimmed = tz.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty { return trimmed }
        }
        return TodoWidgetDate.defaultTimeZoneId
    }

    static func compareRevision(_ a: RawRevision, _ b: RawRevision) -> Bool {
        if a.modifiedAt != b.modifiedAt { return a.modifiedAt < b.modifiedAt }
        if a.logicalCounter != b.logicalCounter { return a.logicalCounter < b.logicalCounter }
        if a.deviceId != b.deviceId { return a.deviceId < b.deviceId }
        return a.revisionId < b.revisionId
    }

    private static func normalizeCategoryName(_ raw: String) -> String {
        raw.trimmingCharacters(in: .whitespacesAndNewlines)
            .precomposedStringWithCompatibilityMapping
            .lowercased()
    }

    private static func unionRoot(_ parent: [String: String], _ key: String) -> String {
        var cur = key
        while let next = parent[cur] {
            cur = next
        }
        return cur
    }

    static func categoryAliases(_ revisions: [RawRevision]) -> [String: String] {
        var parent: [String: String] = [:]
        var names: [String: String] = [:]
        for r in revisions where r.entityType == "projects" || r.entityType == "tags" {
            let key = r.entityKey
            let normName = normalizeCategoryName((r.payload["name"] as? String) ?? "")
            let nameKey = "\(r.entityType):\(normName)"
            if let existing = names[nameKey] {
                let a = unionRoot(parent, key)
                let b = unionRoot(parent, existing)
                if a != b {
                    if a < b {
                        parent[b] = a
                    } else {
                        parent[a] = b
                    }
                }
            } else {
                names[nameKey] = key
            }
        }
        var aliases: [String: String] = [:]
        for r in revisions where r.entityType == "projects" || r.entityType == "tags" {
            let key = r.entityKey
            aliases[key] = unionRoot(parent, key)
        }
        return aliases
    }

    static func entityHeads(_ revisions: [RawRevision]) -> [String: [RawRevision]] {
        let aliases = categoryAliases(revisions)
        func keyOf(_ r: RawRevision) -> String {
            let key = r.entityKey
            return aliases[key] ?? key
        }

        var byId: [String: RawRevision] = [:]
        byId.reserveCapacity(revisions.count)
        for r in revisions { byId[r.revisionId] = r }

        var deps: [String: Int] = [:]
        var children: [String: [String]] = [:]
        var ready: [String] = []
        for r in revisions {
            var missing = 0
            let rKey = keyOf(r)
            for pid in r.parentRevisionIds {
                missing += 1
                if let p = byId[pid], keyOf(p) == rKey {
                    children[pid, default: []].append(r.revisionId)
                }
            }
            deps[r.revisionId] = missing
            if missing == 0 { ready.append(r.revisionId) }
        }

        var valid = Set<String>()
        var idx = 0
        while idx < ready.count {
            let id = ready[idx]
            idx += 1
            valid.insert(id)
            for child in children[id] ?? [] {
                let next = (deps[child] ?? 1) - 1
                deps[child] = next
                if next == 0 { ready.append(child) }
            }
        }

        var parents = Set<String>()
        for r in revisions where valid.contains(r.revisionId) {
            for pid in r.parentRevisionIds { parents.insert(pid) }
        }

        var groups: [String: [RawRevision]] = [:]
        for r in revisions where valid.contains(r.revisionId) && !parents.contains(r.revisionId) {
            groups[keyOf(r), default: []].append(r)
        }
        for key in groups.keys {
            groups[key]?.sort(by: compareRevision)
        }
        return groups
    }

    static func canonicalJson(_ value: Any) -> String {
        if value is NSNull {
            return "null"
        }
        if let str = value as? String {
            return encodeJsonString(str)
        }
        if let num = value as? NSNumber {
            if CFGetTypeID(num) == CFBooleanGetTypeID() {
                return num.boolValue ? "true" : "false"
            }
            let d = num.doubleValue
            if d.isFinite && floor(d) == d && abs(d) <= 9_007_199_254_740_991 {
                return String(num.int64Value)
            }
            return String(d)
        }
        if let arr = value as? [Any] {
            return "[\(arr.map(canonicalJson).joined(separator: ","))]"
        }
        if let dict = value as? [String: Any] {
            let keys = dict.keys.sorted()
            let parts = keys.map { key -> String in
                "\(encodeJsonString(key)):\(canonicalJson(dict[key] ?? NSNull()))"
            }
            return "{\(parts.joined(separator: ","))}"
        }
        return "null"
    }

    private static func encodeJsonString(_ str: String) -> String {
        if let data = try? JSONSerialization.data(withJSONObject: [str]),
           let json = String(data: data, encoding: .utf8),
           json.count >= 2 {
            return String(json.dropFirst().dropLast())
        }
        return "\"\""
    }

    static func revisionState(_ r: RawRevision) -> String {
        var payload = r.payload
        if r.entityType == "projects" || r.entityType == "tags" {
            payload["id"] = NSNull()
        }
        return canonicalJson([r.deleted, payload])
    }

    static func equalStateHeadIds(heads: [RawRevision], winner: RawRevision) -> [String] {
        let targetState = revisionState(winner)
        return heads.filter { revisionState($0) == targetState }.map(\.revisionId)
    }

    /// Recurring tasks share the v3 "daily" kind. Match schedule.js on civil dates.
    static func recurringOccursOn(_ payload: [String: Any], today: Int64) -> Bool {
        let rule = (payload["repeat"] as? String) ?? "daily"
        guard let date = payload["scheduledDate"], !(date is NSNull) else {
            return rule == "daily" // Legacy habits have no start date.
        }
        guard let iso = date as? String, let start = TodoWidgetDate.parseIsoDays(iso),
              today >= start else { return false }
        switch rule {
        case "daily":
            return true
        case "weekdays":
            let weekday = (today + 3) % 7 // 1970-01-01 was Thursday.
            return (weekday + 7) % 7 < 5
        case "weekly":
            return (today - start) % 7 == 0
        case "monthly":
            let anchor = TodoWidgetDate.civilFromDays(start).2
            let day = TodoWidgetDate.civilFromDays(today).2
            return day == anchor || (day < anchor && TodoWidgetDate.civilFromDays(today + 1).2 == 1)
        default:
            return false
        }
    }

    static func projectSnapshot(doc: [String: Any], explicitToday: String? = nil) -> WidgetSnapshotData {
        let tzId = documentTimeZone(doc)
        let today = explicitToday ?? TodoWidgetDate.todayIso(timeZoneId: tzId)
        guard let rawRevs = doc["revisions"] as? [[String: Any]],
              let todayDays = TodoWidgetDate.parseIsoDays(today)
        else {
            return .failed("数据格式无效", today: today, timeZoneId: tzId)
        }

        let revisions = rawRevs.compactMap(RawRevision.init)
        let aliases = categoryAliases(revisions)
        let heads = entityHeads(revisions)

        var current: [String: RawRevision] = [:]
        current.reserveCapacity(heads.count)
        for (k, list) in heads {
            if let winner = list.last { current[k] = winner }
        }

        var idAliases: [String: String] = [:]
        for (k, v) in aliases {
            if let colon = v.firstIndex(of: ":") {
                idAliases[k] = String(v[v.index(after: colon)...])
            } else {
                idAliases[k] = v
            }
        }

        var liveProjects: [String: (String, String)] = [:]
        var completions: [String: Bool] = [:]
        var orders: [String: Double] = [:]

        for (key, r) in current where !r.deleted {
            if r.entityType == "projects" {
                let canonicalId: String
                if let colon = key.firstIndex(of: ":") {
                    canonicalId = String(key[key.index(after: colon)...])
                } else {
                    canonicalId = r.entityId
                }
                let name = (r.payload["name"] as? String) ?? ""
                let color = (r.payload["color"] as? String) ?? ""
                liveProjects[canonicalId] = (name, color)
            } else if r.entityType == "completion" {
                if let done = r.payload["completed"] as? Bool {
                    completions[r.entityId] = done
                }
            } else if r.entityType == "order" {
                if let pos = (r.payload["position"] as? NSNumber)?.doubleValue {
                    orders[r.entityId] = pos
                }
            }
        }

        var byDay: [[(WidgetTaskItem, Double)]] = [[], [], []]
        var daily: [(WidgetTaskItem, Double)] = []

        for r in current.values where r.entityType == "task" && !r.deleted {
            let p = r.payload
            guard let id = p["id"] as? String else { continue }
            let title = (p["title"] as? String) ?? ""
            let kind = (p["kind"] as? String) ?? "one_off"
            let time = p["time"] as? String
            let createdAt = (p["createdAt"] as? NSNumber)?.doubleValue ?? 0

            let rawProjId = p["projectId"] as? String
            let resolvedProjId = rawProjId.map { idAliases["projects:\($0)"] ?? $0 }
            let proj = resolvedProjId.flatMap { liveProjects[$0] }
            let projectName = (proj?.0.isEmpty == false) ? proj?.0 : nil
            let projectColor = (proj?.1.isEmpty == false) ? proj?.1 : nil

            if kind == "daily" {
                guard recurringOccursOn(p, today: todayDays) else { continue }
                let done = completions["\(id)/\(today)"] ?? false
                let isDaily = (p["repeat"] as? String ?? "daily") == "daily"
                let streak = isDaily ? computeDailyStreak(
                    taskId: id,
                    today: today,
                    doneToday: done,
                    legacy: p["legacyStreak"] as? [String: Any],
                    completions: completions
                ) : 0
                daily.append((
                    WidgetTaskItem(
                        id: id,
                        title: title,
                        time: time,
                        completed: done,
                        kind: "daily",
                        day: nil,
                        projectName: projectName,
                        projectColor: projectColor,
                        streak: streak
                    ),
                    createdAt
                ))
            } else {
                let done = (p["completed"] as? Bool) ?? false
                guard let scheduledDate = p["scheduledDate"] as? String,
                      let schedDays = TodoWidgetDate.parseIsoDays(scheduledDate)
                else { continue }
                let (offset, overflow) = schedDays.subtractingReportingOverflow(todayDays)
                if overflow || (offset < 0 && done) { continue }
                if offset <= 2 {
                    let bucket = Int(max(0, offset))
                    byDay[bucket].append((
                        WidgetTaskItem(
                            id: id,
                            title: title,
                            time: time,
                            completed: done,
                            kind: "one_off",
                            day: dayKeys[bucket],
                            projectName: projectName,
                            projectColor: projectColor,
                            streak: 0
                        ),
                        createdAt
                    ))
                }
            }
        }

        func sortBucket(_ list: inout [(WidgetTaskItem, Double)]) {
            list.sort { a, b in
                if a.0.completed != b.0.completed { return !a.0.completed }
                let pa = orders[a.0.id] ?? -a.1
                let pb = orders[b.0.id] ?? -b.1
                if pa != pb { return pa < pb }
                if a.1 != b.1 { return a.1 > b.1 }
                return a.0.id < b.0.id
            }
        }

        for i in 0..<3 { sortBucket(&byDay[i]) }
        sortBucket(&daily)

        var recent: [WidgetTaskItem] = []
        outer: for bucket in byDay {
            for (item, _) in bucket where !item.completed {
                recent.append(item)
                if recent.count >= 3 { break outer }
            }
        }

        let todayTasks = byDay[0].map(\.0)
        let dailyTasks = daily.map(\.0)
        let incomplete = todayTasks.filter { !$0.completed }.count
        let completed = todayTasks.filter { $0.completed }.count

        return WidgetSnapshotData(
            status: .ok,
            timeZoneId: tzId,
            today: today,
            incompleteCount: incomplete,
            completedCount: completed,
            todayTasks: todayTasks,
            recentTasks: recent,
            dailyTasks: dailyTasks
        )
    }

    private static func computeDailyStreak(
        taskId: String,
        today: String,
        doneToday: Bool,
        legacy: [String: Any]?,
        completions: [String: Bool]
    ) -> Int {
        guard var day = doneToday ? today : TodoWidgetDate.shiftIsoDate(today, days: -1) else {
            return 0
        }
        var streak = 0
        while completions["\(taskId)/\(day)"] == true {
            streak += 1
            guard let prev = TodoWidgetDate.shiftIsoDate(day, days: -1) else { break }
            day = prev
        }
        if let legacy = legacy,
           completions["\(taskId)/\(day)"] == nil,
           let lDate = legacy["date"] as? String,
           let lCount = (legacy["count"] as? NSNumber)?.int64Value,
           lCount > 0,
           let start = TodoWidgetDate.shiftIsoDate(lDate, days: 1 - lCount),
           day >= start && day <= lDate
        {
            let prefix = "\(taskId)/"
            var cancelled: String?
            for (k, done) in completions where !done && k.hasPrefix(prefix) {
                let dPart = String(k.dropFirst(prefix.count))
                if dPart >= start && dPart <= day {
                    if let prev = cancelled {
                        if dPart > prev { cancelled = dPart }
                    } else {
                        cancelled = dPart
                    }
                }
            }
            let fromDate = cancelled ?? start
            if let diff = TodoWidgetDate.daysBetween(fromDate, day) {
                let extra = diff + (cancelled != nil ? 0 : 1)
                if extra > 0 {
                    streak += Int(extra)
                }
            }
        }
        return streak
    }
}
