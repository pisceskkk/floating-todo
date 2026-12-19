import Foundation
import SQLite3

/// Lightweight SQLite store for the iOS WidgetKit extension (`libsqlite3.tbd`),
/// sharing `todo-v3.sqlite3` inside the App Group container resolved by `AppGroupResolver`.
enum TodoWidgetStore {
    private static let sqliteTransient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)

    static func sharedDatabasePath() -> String? {
        AppGroupResolver.sharedDatabaseURL()?.path
    }

    static func loadSnapshot(today explicitToday: String? = nil) -> WidgetSnapshotData {
        let fallbackToday = explicitToday ?? TodoWidgetDate.todayIso()
        guard let dbPath = sharedDatabasePath() else {
            return .failed("未配置共享容器", today: fallbackToday)
        }
        guard FileManager.default.fileExists(atPath: dbPath) else {
            return .uninitialized(today: fallbackToday)
        }

        var db: OpaquePointer?
        // Open read-write first so SQLite WAL mode can access/create the -shm index
        // across processes; fall back to read-only if the container is not writable.
        let openResult = sqlite3_open_v2(dbPath, &db, SQLITE_OPEN_READWRITE, nil)
        if openResult != SQLITE_OK {
            if let db = db { sqlite3_close(db) }
            db = nil
            guard sqlite3_open_v2(dbPath, &db, SQLITE_OPEN_READONLY, nil) == SQLITE_OK else {
                if let db = db { sqlite3_close(db) }
                return .failed("无法打开本地数据库", today: fallbackToday)
            }
        }
        guard let db = db else {
            return .failed("无法打开本地数据库", today: fallbackToday)
        }
        defer { sqlite3_close(db) }
        sqlite3_busy_timeout(db, 5000)

        guard let rawJson = queryDocumentJson(db: db) else {
            return .uninitialized(today: fallbackToday)
        }
        guard let data = rawJson.data(using: .utf8),
              let doc = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        else {
            return .failed("本地数据解析失败", today: fallbackToday)
        }
        return TodoWidgetProjector.projectSnapshot(doc: doc, explicitToday: explicitToday)
    }

    @discardableResult
    static func toggleTask(taskId: String, today explicitToday: String? = nil) -> WidgetSnapshotData {
        let fallbackToday = explicitToday ?? TodoWidgetDate.todayIso()
        guard let dbPath = sharedDatabasePath() else {
            return .failed("未配置共享容器", today: fallbackToday)
        }
        guard FileManager.default.fileExists(atPath: dbPath) else {
            return .uninitialized(today: fallbackToday)
        }

        var db: OpaquePointer?
        guard sqlite3_open_v2(dbPath, &db, SQLITE_OPEN_READWRITE, nil) == SQLITE_OK, let db = db else {
            if let db = db { sqlite3_close(db) }
            return .failed("无法写入本地数据库", today: fallbackToday)
        }
        defer { sqlite3_close(db) }
        sqlite3_busy_timeout(db, 5000)
        sqlite3_exec(db, "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;", nil, nil, nil)

        guard sqlite3_exec(db, "BEGIN IMMEDIATE;", nil, nil, nil) == SQLITE_OK else {
            return loadSnapshot(today: explicitToday)
        }

        func rollback() {
            sqlite3_exec(db, "ROLLBACK;", nil, nil, nil)
        }

        guard let rawJson = queryDocumentJson(db: db),
              let data = rawJson.data(using: .utf8),
              var doc = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              (doc["schemaVersion"] as? NSNumber)?.intValue == 3,
              let deviceId = doc["deviceId"] as? String,
              var rawRevs = doc["revisions"] as? [[String: Any]],
              var outbox = doc["outbox"] as? [String]
        else {
            rollback()
            return .failed("不支持的数据版本", today: fallbackToday)
        }

        let tzId = TodoWidgetProjector.documentTimeZone(doc)
        let today = explicitToday ?? TodoWidgetDate.todayIso(timeZoneId: tzId)

        let revisions = rawRevs.compactMap(RawRevision.init)
        let headsMap = TodoWidgetProjector.entityHeads(revisions)
        guard let taskHeads = headsMap["task:\(taskId)"],
              let taskWinner = taskHeads.last,
              !taskWinner.deleted
        else {
            rollback()
            return TodoWidgetProjector.projectSnapshot(doc: doc, explicitToday: today)
        }

        // A widget action can outlive its snapshot after midnight or a sync.
        let kind = (taskWinner.payload["kind"] as? String) ?? "one_off"
        if kind == "daily" {
            guard let todayDays = TodoWidgetDate.parseIsoDays(today),
                  TodoWidgetProjector.recurringOccursOn(taskWinner.payload, today: todayDays)
            else {
                rollback()
                return TodoWidgetProjector.projectSnapshot(doc: doc, explicitToday: today)
            }
        }

        let clockArr = doc["clock"] as? [NSNumber] ?? []
        let clockTime = clockArr.first?.int64Value ?? 0
        let clockCounter = clockArr.count > 1 ? clockArr[1].int64Value : 0
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        let time = max(nowMs, clockTime)
        let counter = (time == clockTime) ? (clockCounter + 1) : 0
        doc["clock"] = [time, counter]

        let revisionId = UUID().uuidString.lowercased()
        let newRev: [String: Any]
        let entityKey: String

        if kind == "daily" {
            let compId = "\(taskId)/\(today)"
            let compKey = "completion:\(compId)"
            let compHeads = headsMap[compKey] ?? []
            let prevWinner = compHeads.last
            let prevDone = (prevWinner != nil && !prevWinner!.deleted)
                ? ((prevWinner!.payload["completed"] as? Bool) ?? false)
                : false
            let parentIds = prevWinner.map {
                TodoWidgetProjector.equalStateHeadIds(heads: compHeads, winner: $0)
            } ?? []
            newRev = [
                "revisionId": revisionId,
                "entityType": "completion",
                "entityId": compId,
                "parentRevisionIds": parentIds,
                "deviceId": deviceId,
                "modifiedAt": time,
                "logicalCounter": counter,
                "deleted": false,
                "payload": [
                    "taskId": taskId,
                    "date": today,
                    "completed": !prevDone,
                ],
            ]
            entityKey = compKey
        } else {
            let prevDone = (taskWinner.payload["completed"] as? Bool) ?? false
            var payload = taskWinner.payload
            payload["completed"] = !prevDone
            let parentIds = TodoWidgetProjector.equalStateHeadIds(heads: taskHeads, winner: taskWinner)
            newRev = [
                "revisionId": revisionId,
                "entityType": "task",
                "entityId": taskId,
                "parentRevisionIds": parentIds,
                "deviceId": deviceId,
                "modifiedAt": time,
                "logicalCounter": counter,
                "deleted": false,
                "payload": payload,
            ]
            entityKey = "task:\(taskId)"
        }

        rawRevs.append(newRev)
        outbox.append(revisionId)
        doc["revisions"] = rawRevs
        doc["outbox"] = outbox
        let nextGen = ((doc["localGeneration"] as? NSNumber)?.int64Value ?? 0) + 1
        doc["localGeneration"] = nextGen

        guard let updatedData = try? JSONSerialization.data(withJSONObject: doc),
              let updatedJson = String(data: updatedData, encoding: .utf8),
              let revData = try? JSONSerialization.data(withJSONObject: newRev),
              let revJson = String(data: revData, encoding: .utf8)
        else {
            rollback()
            return TodoWidgetProjector.projectSnapshot(doc: doc, explicitToday: today)
        }

        let okDoc = execBind(
            db: db,
            sql: "INSERT INTO document(id,json) VALUES(1,?1) ON CONFLICT(id) DO UPDATE SET json=excluded.json",
            params: [updatedJson]
        )
        let okRev = execBind(
            db: db,
            sql: "INSERT OR IGNORE INTO revisions(id,entity_key,json) VALUES(?1,?2,?3)",
            params: [revisionId, entityKey, revJson]
        )
        let okOut = execBind(
            db: db,
            sql: "INSERT OR IGNORE INTO outbox(revision_id) VALUES(?1)",
            params: [revisionId]
        )

        if okDoc && okRev && okOut && sqlite3_exec(db, "COMMIT;", nil, nil, nil) == SQLITE_OK {
            // Checkpoint WAL passively so the main app reads the committed state reliably.
            sqlite3_exec(db, "PRAGMA wal_checkpoint(PASSIVE);", nil, nil, nil)
            return TodoWidgetProjector.projectSnapshot(doc: doc, explicitToday: today)
        } else {
            rollback()
            return loadSnapshot(today: explicitToday)
        }
    }

    private static func queryDocumentJson(db: OpaquePointer) -> String? {
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(db, "SELECT json FROM document WHERE id=1", -1, &stmt, nil) == SQLITE_OK,
              let stmt = stmt
        else {
            return nil
        }
        defer { sqlite3_finalize(stmt) }
        guard sqlite3_step(stmt) == SQLITE_ROW, let cStr = sqlite3_column_text(stmt, 0) else {
            return nil
        }
        return String(cString: cStr)
    }

    private static func execBind(db: OpaquePointer, sql: String, params: [String]) -> Bool {
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK, let stmt = stmt else {
            return false
        }
        defer { sqlite3_finalize(stmt) }
        for (idx, val) in params.enumerated() {
            sqlite3_bind_text(stmt, Int32(idx + 1), val, -1, sqliteTransient)
        }
        return sqlite3_step(stmt) == SQLITE_DONE
    }
}
