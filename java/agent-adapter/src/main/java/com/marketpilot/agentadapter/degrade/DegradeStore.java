package com.marketpilot.agentadapter.degrade;

import java.util.List;
import java.util.Map;

// 降级窗口和命令幂等行的存取。生产用 JDBC（JdbcDegradeStore），单测用内存里的假实现
public interface DegradeStore {

    // 一次降级：opened 起、expires 到点自动恢复；closedAt 为 null 表示还在降级中。时间都是毫秒时间戳
    record Window(long id, String reason, String openedBy, long openedAt, long expiresAt, Long closedAt, String closedBy, String closeReason) {}

    // agent_command 里的一行：status、payload_hash、result（JSON 字符串）、error
    Map<String, Object> findCommand(String idempotencyKey);

    // 正在降级的那一个窗口；没有就返回 null
    Window openWindow();

    // 最近一次已结束的窗口；没有就返回 null
    Window lastClosed();

    // 到点还没恢复的窗口
    List<Window> expired(long now);

    // 降级：作废票据 + 落幂等行 + 开窗口，同一个事务。票据用过、幂等键重复、已有进行中的窗口时抛 DuplicateKeyException。返回窗口 id
    long insertOn(String idempotencyKey, String type, String ticketId, String payloadHash, String payloadJson, String actorUserId, String runId, String stepId,
            String reason, String openedBy, long openedAt, long expiresAt);

    // 恢复：作废票据 + 落幂等行，同一个事务（窗口等开关真关上之后再结束）。票据用过、幂等键重复时抛 DuplicateKeyException
    void insertOff(String idempotencyKey, String type, String ticketId, String payloadHash, String payloadJson, String actorUserId, String runId, String stepId);

    // 结束窗口（只结束还开着的）；返回是否真的结束了这一次
    boolean close(long windowId, long closedAt, String closedBy, String closeReason);

    void updateCommand(String idempotencyKey, String status, String resultJson, String error);

    void audit(String idempotencyKey, String type, String payloadHash, String payloadJson, String actorUserId, String runId, boolean dryRun, String outcome, String message);
}
