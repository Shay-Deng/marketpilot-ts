package com.marketpilot.agentadapter.risk;

import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;

// 底座黑名单规则值的读写（plan-phase2.md D5）：rule_value 形如 "101:user001,user002"，
// 冒号前是接管后发的兜底奖品，后面是逗号分隔的账号。底座逐个比对，列宽 256，只适合演示规模的名单
public final class BlacklistRule {
    // strategy_rule.rule_value 的列宽（底座表结构，不能改）
    public static final int MAX_LENGTH = 256;

    private BlacklistRule() {}

    public record Parsed(String award, List<String> members) {
        public String render() {
            return award + ":" + String.join(",", members);
        }
    }

    public static Parsed parse(String value) {
        if (value == null || !value.contains(":")) throw new IllegalArgumentException("黑名单规则格式不对：" + value);
        String[] parts = value.split(":", 2);
        List<String> members = new ArrayList<>();
        for (String m : parts[1].split(",")) {
            if (!m.isBlank()) members.add(m.trim());
        }
        return new Parsed(parts[0], members);
    }

    // 加上 add、去掉 remove；原有顺序保留，新加的排在后面，不重复
    public static Parsed merge(String value, List<String> add, Set<String> remove) {
        Parsed p = parse(value);
        Set<String> out = new LinkedHashSet<>();
        for (String m : p.members()) {
            if (!remove.contains(m)) out.add(m);
        }
        out.addAll(add);
        return new Parsed(p.award(), new ArrayList<>(out));
    }

    public static boolean fits(Parsed p) {
        return p.render().length() <= MAX_LENGTH;
    }
}
