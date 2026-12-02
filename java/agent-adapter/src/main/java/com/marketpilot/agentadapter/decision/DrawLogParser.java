package com.marketpilot.agentadapter.decision;

import java.time.LocalDateTime;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

// 把底座应用日志里同一次抽奖的几行拼成一条决策记录（纯解析，不碰 IO）。
// 底座日志格式（logback-spring.xml）：%d{yy-MM-dd.HH:mm:ss.SSS} [%-16t] %-5p %-22c{0} -%X{trace-id} %m%n
// 一次抽奖在同一个请求线程里依次打出：
//   活动抽奖，创建订单 userId:U activityId:A orderId:O
//   抽奖策略计算-责任链 U S AWARD MODEL            （MODEL 不是 rule_default 时责任链接管，直接返回，不进规则树）
//   抽奖策略-规则树 userId:U strategyId:S awardId:C  （C 为按概率抽中的候选奖品）
//   决策树引擎【名称】treeId:T node:N code:0000|0001  （每个节点一行）
//   抽奖策略计算-规则树 U S FINAL VALUE              （FINAL 为最终发放的奖品）
public class DrawLogParser {
    private static final Pattern HEADER = Pattern.compile("^(\\d{2}-\\d{2}-\\d{2}\\.\\d{2}:\\d{2}:\\d{2}\\.\\d{3}) \\[([^\\]]+)\\]\\s+\\S+\\s+\\S+\\s+-\\S*\\s(.*)$");
    private static final DateTimeFormatter TIME = DateTimeFormatter.ofPattern("yy-MM-dd.HH:mm:ss.SSS");
    private static final Pattern ORDER = Pattern.compile("活动抽奖，创建订单 userId:(\\S+) activityId:(\\d+) orderId:(\\S+)");
    private static final Pattern CHAIN = Pattern.compile("抽奖策略计算-责任链 (\\S+) (\\d+) (\\d+) (\\S+)");
    private static final Pattern CANDIDATE = Pattern.compile("抽奖策略-规则树 userId:(\\S+) strategyId:(\\d+) awardId:(\\d+)");
    private static final Pattern NODE = Pattern.compile("决策树引擎【[^】]*】treeId:(\\S+) node:(\\S+) code:(\\d{4})");
    private static final Pattern TREE_DONE = Pattern.compile("抽奖策略计算-规则树 (\\S+) (\\d+) (\\d+) ");

    public static final String ALLOW = "0000";
    public static final String TAKE_OVER = "0001";

    // 规则树经过的一个节点
    public record Step(String node, String code) {}

    public record Decision(
            String orderId,
            String userId,
            long activityId,
            Long strategyId,
            LocalDateTime at,
            String chainNode,
            Integer chainAwardId,
            boolean takeover,
            Integer candidateAwardId,
            String treeId,
            List<Step> path,
            Integer awardId) {

        public String code(String node) {
            for (Step s : path) if (s.node().equals(node)) return s.code();
            return null;
        }

        public boolean fallback() {
            return code("rule_luck_award") != null;
        }

        // 库存节点 TAKE_OVER = 扣减成功
        public boolean stockDeducted() {
            return TAKE_OVER.equals(code("rule_stock"));
        }

        // 库存节点 ALLOW = 扣减失败（库存不足），放行到兜底
        public boolean stockFailed() {
            return ALLOW.equals(code("rule_stock"));
        }

        // 走兜底的可解释原因：次数锁拦截 / 库存不足；都不是则为 null（规则树接错）
        public String fallbackReason() {
            if (!fallback()) return null;
            if (TAKE_OVER.equals(code("rule_lock"))) return "QUOTA_LOCK";
            if (stockFailed()) return "STOCK_EMPTY";
            return null;
        }

        public String pathText() {
            List<String> p = new ArrayList<>();
            for (Step s : path) p.add(s.node() + ":" + s.code());
            return String.join(",", p);
        }
    }

    // 进行中的一次抽奖（按线程）
    private static final class Draft {
        String orderId;
        String userId;
        long activityId;
        Long strategyId;
        LocalDateTime at;
        String chainNode;
        Integer chainAwardId;
        boolean takeover;
        Integer candidate;
        String treeId;
        final List<Step> path = new ArrayList<>();

        Decision done(Integer awardId) {
            return new Decision(orderId, userId, activityId, strategyId, at, chainNode, chainAwardId, takeover, candidate, treeId, List.copyOf(path), awardId);
        }
    }

    private final Map<String, Draft> byThread = new HashMap<>();

    // 喂一行；这一行让某次抽奖结束时返回它的决策，否则返回 null
    public Decision feed(String line) {
        Matcher h = HEADER.matcher(line);
        if (!h.matches()) return null;
        String thread = h.group(2).trim();
        String msg = h.group(3);
        Matcher m;
        if ((m = ORDER.matcher(msg)).find()) {
            // 同一线程开始新的一次抽奖：上一次没走完的（例如抽奖报错）直接丢弃
            Draft d = new Draft();
            d.userId = m.group(1);
            d.activityId = Long.parseLong(m.group(2));
            d.orderId = m.group(3);
            d.at = LocalDateTime.parse(h.group(1), TIME);
            byThread.put(thread, d);
            return null;
        }
        Draft d = byThread.get(thread);
        if (d == null) return null;
        if ((m = CHAIN.matcher(msg)).find()) {
            if (!m.group(1).equals(d.userId)) return null;
            d.strategyId = Long.parseLong(m.group(2));
            d.chainAwardId = Integer.parseInt(m.group(3));
            String model = m.group(4);
            d.chainNode = switch (model) {
                case "rule_blacklist" -> "BLACKLIST";
                case "rule_weight" -> "WEIGHT";
                default -> "DEFAULT";
            };
            // 底座 AbstractRaffleStrategy：责任链结果不是 rule_default 就直接返回，不进规则树
            if (!"rule_default".equals(model)) {
                d.takeover = true;
                byThread.remove(thread);
                return d.done(d.chainAwardId);
            }
            return null;
        }
        if ((m = CANDIDATE.matcher(msg)).find()) {
            if (m.group(1).equals(d.userId)) d.candidate = Integer.parseInt(m.group(3));
            return null;
        }
        if ((m = NODE.matcher(msg)).find()) {
            d.treeId = m.group(1);
            d.path.add(new Step(m.group(2), m.group(3)));
            return null;
        }
        if ((m = TREE_DONE.matcher(msg)).find()) {
            if (!m.group(1).equals(d.userId)) return null;
            byThread.remove(thread);
            return d.done(Integer.parseInt(m.group(3)));
        }
        return null;
    }
}
