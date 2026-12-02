package com.marketpilot.agentadapter.decision;

import com.marketpilot.agentadapter.base.OwnDb;
import com.marketpilot.agentadapter.config.AdapterProperties;
import com.marketpilot.agentadapter.decision.DrawLogParser.Decision;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.channels.FileChannel;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.nio.file.attribute.BasicFileAttributes;
import java.time.Instant;
import java.time.ZoneId;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;

// 只读跟踪底座的应用日志（agent.base.log-path），把每次抽奖的责任链 / 规则树决策写进自己的库 agent_draw_decision。
// 部署时把底座的日志目录只读挂进来；不配路径就不启用，S3/S4 退回按配置 + 中奖结果推断。
// 轮转：文件身份（inode）变了或文件变短，从新文件开头读；旧文件里还没读到的尾巴会丢（每秒轮询一次，最多丢一秒内的几行）
@Component
public class DecisionLogIndexer {
    private static final Logger log = LoggerFactory.getLogger(DecisionLogIndexer.class);
    // 每次最多读这么多字节，读不完下一轮接着读
    private static final int CHUNK = 4 * 1024 * 1024;
    private static final int MAX_CHUNKS_PER_TICK = 16;

    private final OwnDb own;
    private final String path;
    // 日志时间戳的时区 → 底座数据库墙上时间的时区（agent_draw_decision 和底座其它时间一样存数据库墙上时间）
    private final ZoneId logZone;
    private final ZoneId dbZone;
    private final DrawLogParser parser = new DrawLogParser();
    private volatile Instant lastIndexedAt;
    private volatile String lastError;
    private volatile long indexed;

    public DecisionLogIndexer(OwnDb own, AdapterProperties props) {
        this.own = own;
        this.path = props.base().logPath();
        String lz = props.base().logZone();
        this.logZone = lz == null || lz.isBlank() ? ZoneId.systemDefault() : ZoneId.of(lz);
        this.dbZone = ZoneId.of(props.base().zone());
    }

    public boolean enabled() {
        return path != null && !path.isBlank();
    }

    public Map<String, Object> status() {
        return Map.of(
                "enabled", enabled(),
                "path", enabled() ? path : "",
                "logZone", logZone.getId(),
                "indexed", indexed,
                "lastIndexedAt", lastIndexedAt == null ? "" : lastIndexedAt.toString(),
                "error", lastError == null ? "" : lastError);
    }

    @Scheduled(fixedDelay = 1000, initialDelay = 1000)
    public synchronized void tick() {
        if (!enabled()) return;
        try {
            for (int i = 0; i < MAX_CHUNKS_PER_TICK && poll(); i++) {
                // 还有没读完的就接着读
            }
            lastError = null;
        } catch (Exception e) {
            if (!String.valueOf(e.getMessage()).equals(lastError)) log.warn("解析底座日志失败：{}", e.getMessage());
            lastError = String.valueOf(e.getMessage());
        }
    }

    // 读一块；返回 true 表示文件里还有没读完的内容
    private boolean poll() throws IOException {
        Path p = Path.of(path);
        if (!Files.exists(p)) throw new IOException("底座日志文件不存在：" + path);
        BasicFileAttributes a = Files.readAttributes(p, BasicFileAttributes.class);
        String key = String.valueOf(a.fileKey() != null ? a.fileKey() : a.creationTime());
        long size = a.size();
        long offset = 0;
        List<Map<String, Object>> row = own.jdbc().queryForList("select file_key, read_offset from agent_log_offset where file_path = ?", path);
        if (!row.isEmpty() && key.equals(row.get(0).get("file_key"))) {
            long saved = ((Number) row.get(0).get("read_offset")).longValue();
            if (saved <= size) offset = saved;
        }
        if (offset >= size) {
            if (row.isEmpty() || !key.equals(row.get(0).get("file_key"))) saveOffset(key, offset);
            return false;
        }

        byte[] bytes = new byte[(int) Math.min(CHUNK, size - offset)];
        try (FileChannel ch = FileChannel.open(p, StandardOpenOption.READ)) {
            ByteBuffer buf = ByteBuffer.wrap(bytes);
            long pos = offset;
            while (buf.hasRemaining()) {
                int n = ch.read(buf, pos);
                if (n < 0) break;
                pos += n;
            }
        }
        // 只处理完整的行；最后半行留到下一轮
        int end = bytes.length - 1;
        while (end >= 0 && bytes[end] != '\n') end--;
        if (end < 0) {
            // 一整块都没有换行：超长行，跳过这块
            if (bytes.length == CHUNK) saveOffset(key, offset + bytes.length);
            return bytes.length == CHUNK;
        }
        String text = new String(bytes, 0, end + 1, StandardCharsets.UTF_8);
        List<Decision> found = new ArrayList<>();
        for (String line : text.split("\n")) {
            Decision d = parser.feed(line.endsWith("\r") ? line.substring(0, line.length() - 1) : line);
            if (d != null) found.add(d);
        }
        save(found);
        saveOffset(key, offset + end + 1);
        lastIndexedAt = Instant.now();
        return offset + end + 1 < size;
    }

    private void save(List<Decision> ds) {
        if (ds.isEmpty()) return;
        own.jdbc().batchUpdate(
                "insert ignore into agent_draw_decision (order_id, user_id, activity_id, strategy_id, draw_time, chain_node, chain_award_id, takeover, "
                        + "candidate_award_id, tree_id, tree_path, award_id, source_file) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                ds,
                200,
                (ps, d) -> {
                    ps.setString(1, d.orderId());
                    ps.setString(2, d.userId());
                    ps.setLong(3, d.activityId());
                    ps.setObject(4, d.strategyId());
                    ps.setObject(5, d.at().atZone(logZone).withZoneSameInstant(dbZone).toLocalDateTime());
                    ps.setString(6, d.chainNode());
                    ps.setObject(7, d.chainAwardId());
                    ps.setBoolean(8, d.takeover());
                    ps.setObject(9, d.candidateAwardId());
                    ps.setString(10, d.treeId());
                    ps.setString(11, d.pathText());
                    ps.setObject(12, d.awardId());
                    ps.setString(13, path);
                });
        indexed += ds.size();
    }

    private void saveOffset(String key, long offset) {
        own.jdbc().update(
                "insert into agent_log_offset (file_path, file_key, read_offset) values (?, ?, ?) on duplicate key update file_key = values(file_key), read_offset = values(read_offset)",
                path, key, offset);
    }
}
