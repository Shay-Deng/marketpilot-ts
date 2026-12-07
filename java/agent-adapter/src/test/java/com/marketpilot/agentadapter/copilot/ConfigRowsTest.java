package com.marketpilot.agentadapter.copilot;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import java.math.BigDecimal;
import java.sql.Timestamp;
import java.time.LocalDateTime;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;

class ConfigRowsTest {
    private static final ObjectMapper JSON = new ObjectMapper();

    // 和 TS draftToBaseRows 的输出同形状的一份最小配置
    private static final String ROWS = """
            {"raffleActivity":{"activity_id":900001,"activity_name":"a","activity_desc":"d","begin_date_time":"2026-11-11 00:00:00",
              "end_date_time":"2026-11-12 00:00:00","strategy_id":900001,"state":"open"},
             "raffleActivityCount":[{"activity_count_id":9101,"total_count":1,"day_count":1,"month_count":1}],
             "raffleActivitySku":[{"sku":9001,"activity_id":900001,"activity_count_id":9101,"stock_count":10,"stock_count_surplus":10,"product_amount":"5.00"}],
             "strategy":{"strategy_id":900001,"strategy_desc":"d","rule_models":null},
             "strategyAward":[
               {"strategy_id":900001,"award_id":101,"award_title":"t","award_subtitle":null,"award_count":10,"award_count_surplus":10,"award_rate":"0.9000","rule_models":"s900001_base","sort":1},
               {"strategy_id":900001,"award_id":102,"award_title":"t","award_subtitle":null,"award_count":10,"award_count_surplus":10,"award_rate":"0.1000","rule_models":"s900001_base","sort":2}],
             "strategyRule":[],
             "ruleTree":[{"tree_id":"s900001_base","tree_name":"base","tree_desc":null,"tree_node_rule_key":"rule_stock"}],
             "ruleTreeNode":[{"tree_id":"s900001_base","rule_key":"rule_stock","rule_desc":"x","rule_value":null}],
             "ruleTreeNodeLine":[]}
            """;

    @Test
    void validRowsHaveNoProblems() throws Exception {
        assertEquals(List.of(), ConfigRows.integrityProblems(JSON.readTree(ROWS)));
    }

    @Test
    void foreignTreeAndBadRateSumAreCaught() throws Exception {
        ObjectNode rows = (ObjectNode) JSON.readTree(ROWS);
        ((ObjectNode) rows.path("ruleTree").get(0)).put("tree_id", "tree_lock_1");
        ((ObjectNode) rows.path("strategyAward").get(1)).put("award_rate", "0.2000");
        List<String> p = ConfigRows.integrityProblems(rows);
        assertTrue(p.stream().anyMatch(s -> s.contains("前缀")), p.toString());
        assertTrue(p.stream().anyMatch(s -> s.contains("不等于 1")), p.toString());
    }

    @Test
    void missingTableIsCaught() throws Exception {
        ObjectNode rows = (ObjectNode) JSON.readTree(ROWS);
        rows.remove("ruleTreeNode");
        assertEquals(List.of("缺少 ruleTreeNode"), ConfigRows.integrityProblems(rows));
    }

    @Test
    @SuppressWarnings("unchecked")
    void hashIgnoresRemainingStockButNotConfig() throws Exception {
        Map<String, Object> a = JSON.readValue(ROWS, Map.class);
        Map<String, Object> b = JSON.readValue(ROWS, Map.class);
        ((Map<String, Object>) ((List<Object>) b.get("strategyAward")).get(0)).put("award_count_surplus", 3);
        assertEquals(ConfigRows.hash(a), ConfigRows.hash(b));
        ((Map<String, Object>) ((List<Object>) b.get("strategyAward")).get(0)).put("award_rate", "0.8000");
        assertNotEquals(ConfigRows.hash(a), ConfigRows.hash(b));
    }

    @Test
    void normalizeMatchesTsShapes() {
        Map<String, Object> row = new LinkedHashMap<>();
        row.put("award_rate", new BigDecimal("0.0300"));
        row.put("begin_date_time", Timestamp.valueOf(LocalDateTime.of(2026, 11, 11, 0, 0)));
        row.put("award_id", 101);
        Map<String, Object> n = ConfigRows.normalize(row, List.of("award_rate", "begin_date_time", "award_id"));
        assertEquals("0.0300", n.get("award_rate"));
        assertEquals("2026-11-11 00:00:00", n.get("begin_date_time"));
        assertEquals(101L, n.get("award_id"));
    }

    @Test
    void lockKeysCoverTheNextValuesToBeSold() {
        assertEquals(List.of("k_40", "k_41", "k_42"), ConfigRows.lockKeysToClear("k", 40, 3));
    }

    @Test
    void cellsOfO1AndOLogNTables() {
        assertEquals(Map.of(101, 2L, 102, 1L), ConfigRows.cellsOf(Map.of("0", "101", "1", "102", "2", "101"), false));
        Map<String, String> ologn = Map.of(
                "{\"@class\":\"java.util.HashMap\",\"1\":99950}", "101",
                "{\"@class\":\"java.util.HashMap\",\"99951\":100000}", "102");
        assertEquals(Map.of(101, 99950L, 102, 50L), ConfigRows.cellsOf(ologn, true));
    }
}
