package com.marketpilot.agentadapter.inject;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.marketpilot.agentadapter.base.BaseDb;
import com.marketpilot.agentadapter.base.OwnDb;
import com.marketpilot.agentadapter.config.AdapterProperties;
import com.marketpilot.agentadapter.config.ApiException;
import com.zaxxer.hikari.HikariConfig;
import com.zaxxer.hikari.HikariDataSource;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.time.Instant;
import java.time.LocalDateTime;
import java.util.ArrayList;
import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Random;
import java.util.UUID;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.amqp.rabbit.core.RabbitTemplate;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;

// 真实底座上的故障注入器（只在测试环境打开 agent.inject.enabled）。
// 原则：抽奖走底座自己的 HTTP 接口，故障用真实手段制造（下游服务不可用、改黑名单配置），只有"让故障看起来已经持续了一段时间"
// 这一步会把注入用户的几行记录时间往前平移，否则要真等 5 分钟才过 S7 的时限。
//   F1 发奖消息丢失：给 send_award 队列临时下发 max-length=0 + reject-publish 策略 → 用户抽奖 → 底座投递被拒收，
//      但它不开发布确认，任务表照样标成已发送，中奖记录停在 create → 撤销策略。消息丢失是底座真实存在的缺陷，不是造假数据。
//   F6 黑名单接管：把目标用户加进策略的黑名单规则 → 抽奖
@Service
public class InjectService {
    private static final Logger log = LoggerFactory.getLogger(InjectService.class);
    private static final ObjectMapper JSON = new ObjectMapper();
    public static final long ACTIVITY_ID = 100301L;
    // 给测试用户充抽奖次数的 sku（活动 100301）
    private static final String RECHARGE_SKU = "9011";
    private static final String REJECT_POLICY = "marketpilot-f1-reject";
    // 发放后会回写到账状态的奖品类型（底座 UserCreditRandomAward：条件更新 award_state create → completed）
    private static final String CREDIT_AWARD_KEY = "user_credit_random";
    private static final List<String> ORIGINAL_BLACKLIST = List.of("user001", "user002", "user003");

    private final AdapterProperties props;
    private final BaseDb base;
    private final OwnDb own;
    private final RabbitTemplate rabbit;
    private final HttpClient http = HttpClient.newBuilder().version(HttpClient.Version.HTTP_1_1).connectTimeout(Duration.ofSeconds(3)).build();
    private JdbcTemplate[] writers;

    public InjectService(AdapterProperties props, BaseDb base, OwnDb own, RabbitTemplate rabbit) {
        this.props = props;
        this.base = base;
        this.own = own;
        this.rabbit = rabbit;
    }

    public record Injected(String scenario, String targetUserId, String activityId, String ticketText, Map<String, Object> expected, String reportedAt, Map<String, Object> notes) {}

    public synchronized Injected inject(String scenario, long seed) {
        if (!props.inject().enabled()) throw ApiException.denied("故障注入器没有打开（AGENT_INJECT_ENABLED=true 只用于测试环境）");
        Random rnd = new Random(seed);
        String tag = Long.toString(Math.abs(rnd.nextLong()) % 1_000_000L + 1_000_000L, 36);
        String target = "mp_" + tag;
        List<String> background = new ArrayList<>();
        for (int i = 1; i <= 6; i++) background.add("mp_" + tag + "_bg" + i);

        call("GET", "/api/v1/raffle/activity/armory?activityId=" + ACTIVITY_ID, null);
        List<String> all = new ArrayList<>(background);
        all.add(target);
        for (String u : all) recharge(u);
        for (String u : all) waitAccount(u);

        Map<String, Object> notes = new LinkedHashMap<>();
        return switch (scenario) {
            case "F1" -> f1(target, background, notes);
            case "F6" -> f6(target, background, notes);
            default -> throw ApiException.invalid("真实底座目前支持注入 F1（发奖消息丢失）和 F6（黑名单接管）；其余场景请用仿真底座");
        };
    }

    private Injected f1(String target, List<String> background, Map<String, Object> notes) {
        LocalDateTime now = LocalDateTime.now(base.zone());
        Map<Integer, String> keys = awardKeys(strategyId());
        // 候选用户在故障期间各抽一次，只留下抽中随机积分（user_credit_random）的：这类奖品发放后会回写到账状态，
        // 补发后能回读核对。底座另外两类奖品有各自的缺陷（openai_use_count 发放成功也不回写状态，openai_model 没有发放实现），
        // 抽到它们的候选人会让"哪一笔卡住、为什么卡住"变得含糊，所以跳过
        List<String> candidates = new ArrayList<>();
        candidates.add(target);
        candidates.addAll(background);
        List<String> stuck = new ArrayList<>();
        List<String> skipped = new ArrayList<>();
        int next = 0;
        try {
            putRejectPolicy();
            // 等策略生效后再抽奖
            sleep(1500);
            while (next < candidates.size() && stuck.size() < 3) {
                String u = candidates.get(next++);
                JsonNode d = draw(u);
                if (CREDIT_AWARD_KEY.equals(keys.get(d.path("awardId").asInt()))) stuck.add(u);
                else skipped.add(u);
            }
            // 底座的发奖消息由抽奖线程异步投递，留出时间让消息被拒收
            sleep(2000);
        } finally {
            deleteRejectPolicy();
        }
        if (stuck.isEmpty()) throw new IllegalStateException("候选用户都没有抽中随机积分，换个 seed 重试");
        target = stuck.get(0);
        // 恢复后的正常流量
        for (String u : candidates.subList(next, candidates.size())) draw(u);

        // 时间平移：让"消息丢失"发生在 10 分钟前（超过 S7 的 5 分钟时限），运维事件与之对齐
        int shifted = 0;
        for (String u : stuck) shifted += shift(u, 10);
        String event = "ev-" + UUID.randomUUID().toString().substring(0, 8);
        ops(event + "-on", now.minusMinutes(12), "DEPLOY", "rabbitmq:" + props.base().sendAwardQueue(),
                "MQ 变更：给发奖队列 " + props.base().sendAwardQueue() + " 下发限流策略 max-length=0、overflow=reject-publish，新消息被拒收");
        ops(event + "-off", now.minusMinutes(3), "DEPLOY", "rabbitmq:" + props.base().sendAwardQueue(), "MQ 变更回滚：撤销发奖队列的限流策略");
        notes.put("stuckUsers", stuck);
        notes.put("skippedUsers", skipped);
        notes.put("shiftedRows", shifted);
        String title = awardTitle(target);
        return new Injected("F1", target, String.valueOf(ACTIVITY_ID),
                "用户 " + target + " 反馈：十分钟前在活动 " + ACTIVITY_ID + " 抽中了「" + title + "」，到现在还没到账，请帮忙查一下。",
                Map.of("verdict", "ROOT_CAUSE_FOUND", "stage", "S7", "code", "AWARD_TASK_STUCK", "keyEvidence", List.of("BREAK", "STAGE_STATS", "CHANGE")),
                Instant.now().toString(), notes);
    }

    private Injected f6(String target, List<String> background, Map<String, Object> notes) {
        // 黑名单：保留底座原有的成员，加上本次的目标用户（之前注入的测试用户先清掉，免得越积越多）
        long sid = strategyId();
        String current = writer(0).queryForObject("select rule_value from strategy_rule where strategy_id = ? and rule_model = 'rule_blacklist'", String.class, sid);
        String award = current.split(":", 2)[0];
        List<String> members = new ArrayList<>(ORIGINAL_BLACKLIST);
        members.add(target);
        writer(0).update("update strategy_rule set rule_value = ? where strategy_id = ? and rule_model = 'rule_blacklist'", award + ":" + String.join(",", members), sid);
        own.jdbc().update("insert into agent_config_change (change_id, activity_id, change_time, summary) values (?, ?, ?, ?)",
                "chg-" + UUID.randomUUID().toString().substring(0, 8), ACTIVITY_ID, LocalDateTime.now(base.zone()), "策略 " + sid + " 黑名单新增用户 " + target);
        draw(target);
        draw(target);
        for (String u : background.subList(0, 3)) draw(u);
        notes.put("blacklist", members);
        return new Injected("F6", target, String.valueOf(ACTIVITY_ID),
                "用户 " + target + " 反馈：在活动 " + ACTIVITY_ID + " 抽了两次都只拿到随机积分，怀疑系统有问题，请帮忙查一下。",
                Map.of("verdict", "NO_ISSUE", "code", "BLACKLIST_TAKEOVER", "keyEvidence", List.of("EXPECTED_OUTCOME")),
                Instant.now().toString(), notes);
    }

    // ---------- 底座交互 ----------

    // 走底座自己的返利消息给测试用户充抽奖次数（底座 RebateMessageCustomer → 活动额度下单）
    private void recharge(String userId) {
        Map<String, Object> data = new LinkedHashMap<>();
        data.put("userId", userId);
        data.put("rebateDesc", "MarketPilot 测试充值");
        data.put("rebateType", "sku");
        data.put("rebateConfig", RECHARGE_SKU);
        data.put("bizId", userId + "_mp_recharge");
        rabbit.convertAndSend("", "send_rebate", json(Map.of("id", String.valueOf(System.nanoTime() % 100_000_000_000L), "timestamp", System.currentTimeMillis(), "data", data)));
    }

    private void waitAccount(String userId) {
        for (int i = 0; i < 40; i++) {
            Integer n = base.shardOf(userId).queryForObject("select count(*) from raffle_activity_account where user_id = ? and activity_id = ?", Integer.class, userId, ACTIVITY_ID);
            if (n != null && n > 0) return;
            sleep(250);
        }
        throw new IllegalStateException("测试用户 " + userId + " 的抽奖次数没有充上（检查底座的 send_rebate 消费者）");
    }

    private JsonNode draw(String userId) {
        JsonNode r = call("POST", "/api/v1/raffle/activity/draw", "{\"userId\":\"" + userId + "\",\"activityId\":" + ACTIVITY_ID + "}");
        if (!"0000".equals(r.path("code").asText())) throw new IllegalStateException("底座抽奖失败：" + r);
        return r.path("data");
    }

    private String awardTitle(String userId) {
        List<String> t = base.shardOf(userId).queryForList(
                "select award_title from " + base.table("user_award_record", userId) + " where user_id = ? order by award_time desc limit 1", String.class, userId);
        return t.isEmpty() ? "奖品" : t.get(0);
    }

    // 把用户的抽奖单、中奖记录、任务的时间往前平移 minutes 分钟
    private int shift(String userId, int minutes) {
        JdbcTemplate w = writer(base.router().route(userId).db());
        String uro = base.table("user_raffle_order", userId);
        String uar = base.table("user_award_record", userId);
        int n = 0;
        n += w.update("update " + uro + " set order_time = order_time - interval ? minute, create_time = create_time - interval ? minute, update_time = update_time - interval ? minute where user_id = ?", minutes, minutes, minutes, userId);
        n += w.update("update " + uar + " set award_time = award_time - interval ? minute, create_time = create_time - interval ? minute, update_time = update_time - interval ? minute where user_id = ?", minutes, minutes, minutes, userId);
        n += w.update("update task set create_time = create_time - interval ? minute, update_time = update_time - interval ? minute where user_id = ? and topic = 'send_award'", minutes, minutes, userId);
        return n;
    }

    private void ops(String id, LocalDateTime at, String type, String target, String detail) {
        own.jdbc().update("insert into agent_ops_event (event_id, activity_id, event_time, event_type, target, detail) values (?, ?, ?, ?, ?, ?)",
                id, ACTIVITY_ID, at, type, target, detail);
    }

    private long strategyId() {
        return base.config().queryForObject("select strategy_id from raffle_activity where activity_id = ?", Long.class, ACTIVITY_ID);
    }

    private Map<Integer, String> awardKeys(long sid) {
        Map<Integer, String> m = new LinkedHashMap<>();
        base.config().query("select sa.award_id, a.award_key from strategy_award sa join award a on a.award_id = sa.award_id where sa.strategy_id = ?",
                rs -> { m.put(rs.getInt(1), rs.getString(2)); }, sid);
        return m;
    }

    // 给发奖队列下发"拒收"策略：底座投递消息不开发布确认（publisher confirm），被拒收也照样把任务标成已发送——
    // 这是底座真实存在的消息丢失缺陷，注入器只是触发它
    private void putRejectPolicy() {
        mgmt("PUT", "/api/policies/%2F/" + REJECT_POLICY,
                "{\"pattern\":\"^" + props.base().sendAwardQueue() + "$\",\"definition\":{\"max-length\":0,\"overflow\":\"reject-publish\"},\"apply-to\":\"queues\",\"priority\":100}");
        log.warn("F1 注入：{} 队列开始拒收消息", props.base().sendAwardQueue());
    }

    private void deleteRejectPolicy() {
        try {
            mgmt("DELETE", "/api/policies/%2F/" + REJECT_POLICY, null);
            log.warn("F1 注入结束：{} 队列恢复", props.base().sendAwardQueue());
        } catch (Exception e) {
            log.error("撤销拒收策略失败，请手工删除 RabbitMQ 策略 {}", REJECT_POLICY, e);
        }
    }

    private void mgmt(String method, String path, String body) {
        String auth = Base64.getEncoder().encodeToString(props.inject().rabbitmqManagementAuth().getBytes(StandardCharsets.UTF_8));
        HttpRequest.Builder b = HttpRequest.newBuilder(URI.create(props.inject().rabbitmqManagementUrl() + path))
                .timeout(Duration.ofSeconds(5))
                .header("Authorization", "Basic " + auth)
                .header("Content-Type", "application/json");
        b = body == null ? b.method(method, HttpRequest.BodyPublishers.noBody()) : b.method(method, HttpRequest.BodyPublishers.ofString(body));
        try {
            HttpResponse<String> r = http.send(b.build(), HttpResponse.BodyHandlers.ofString());
            if (r.statusCode() >= 300 && r.statusCode() != 404) throw new IllegalStateException("RabbitMQ 管理接口 " + r.statusCode() + ": " + r.body());
        } catch (RuntimeException e) {
            throw e;
        } catch (Exception e) {
            throw new IllegalStateException(e);
        }
    }

    private JsonNode call(String method, String path, String body) {
        HttpRequest.Builder b = HttpRequest.newBuilder(URI.create(props.inject().baseApiUrl() + path)).timeout(Duration.ofSeconds(10)).header("Content-Type", "application/json");
        b = body == null ? b.method(method, HttpRequest.BodyPublishers.noBody()) : b.method(method, HttpRequest.BodyPublishers.ofString(body));
        try {
            HttpResponse<String> r = http.send(b.build(), HttpResponse.BodyHandlers.ofString());
            return JSON.readTree(r.body());
        } catch (Exception e) {
            throw new IllegalStateException("调用底座接口失败 " + path + "：" + e.getMessage(), e);
        }
    }

    // 有写权限的连接（只有注入器用）：0 = 配置库，1..n = 分库
    private synchronized JdbcTemplate writer(int db) {
        if (writers == null) {
            writers = new JdbcTemplate[base.router().dbCount() + 1];
            for (int i = 0; i <= base.router().dbCount(); i++) {
                HikariConfig c = new HikariConfig();
                c.setJdbcUrl(props.base().jdbcPrefix() + "/" + (i == 0 ? "big_market" : String.format("big_market_%02d", i)) + "?useSSL=false&allowPublicKeyRetrieval=true");
                c.setUsername(props.inject().user());
                c.setPassword(props.inject().password());
                c.setMaximumPoolSize(2);
                c.setPoolName("inject-" + i);
                writers[i] = new JdbcTemplate(new HikariDataSource(c));
            }
        }
        return writers[db];
    }

    private static String json(Object o) {
        try {
            return JSON.writeValueAsString(o);
        } catch (Exception e) {
            throw new IllegalStateException(e);
        }
    }

    private static void sleep(long ms) {
        try {
            Thread.sleep(ms);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
    }
}
