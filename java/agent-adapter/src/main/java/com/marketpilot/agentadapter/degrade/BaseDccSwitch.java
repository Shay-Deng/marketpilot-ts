package com.marketpilot.agentadapter.degrade;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.HexFormat;
import java.util.concurrent.ThreadLocalRandom;
import org.springframework.stereotype.Component;

// 底座自带的降级开关（不改底座任何代码）：
//   写：底座的 DCC 接口 /api/v1/raffle/dcc/update_config?key=degradeSwitch&value=open|close，底座把值写进 Zookeeper，
//       各实例监听到后更新抽奖接口里的 degradeSwitch 字段
//   回读：用一个没有账户的探测用户调一次抽奖。抽奖入口第一步就检查降级开关，降级时直接返回 0004「活动已降级」；
//       不降级时会在额度检查那一步被拦下（账户不存在），两种情况都不写任何数据
// 这两个底座接口都只在内网：公网的白名单（deploy/showcase.caddy）不放行 dcc 接口
@Component
public class BaseDccSwitch implements DegradeSwitch {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final String DEGRADED = "0004";

    private final DegradeProperties props;
    private final HttpClient http = HttpClient.newBuilder().version(HttpClient.Version.HTTP_1_1).connectTimeout(Duration.ofSeconds(3)).build();

    public BaseDccSwitch(DegradeProperties props) {
        this.props = props;
    }

    @Override
    public void set(boolean open) {
        JsonNode r = call("GET", "/api/v1/raffle/dcc/update_config?key=degradeSwitch&value=" + (open ? "open" : "close"), null);
        if (!"0000".equals(r.path("code").asText())) {
            // 底座的 DCC 没连上 Zookeeper 时返回 0001
            throw new IllegalStateException("底座拒绝修改降级开关：" + r.path("code").asText() + " " + r.path("info").asText() + "（检查底座是否连上 Zookeeper）");
        }
    }

    @Override
    public boolean awaitDegraded(boolean expected) {
        // 底座靠 Zookeeper 监听更新开关，一般几毫秒；最多等 3 秒
        for (int i = 0; i < 15; i++) {
            try {
                if (probeDegraded() == expected) return true;
            } catch (RuntimeException e) {
                // 底座暂时不通：下一轮再试
            }
            sleep(200);
        }
        return false;
    }

    // 探测抽奖：每次换一个用户，免得被底座的按用户限流拦下（限流在降级检查之前）
    private boolean probeDegraded() {
        String user = "mp_probe_" + HexFormat.of().toHexDigits(ThreadLocalRandom.current().nextInt());
        JsonNode r = call("POST", "/api/v1/raffle/activity/draw", "{\"userId\":\"" + user + "\",\"activityId\":" + props.probeActivityId() + "}");
        return DEGRADED.equals(r.path("code").asText());
    }

    private JsonNode call(String method, String path, String body) {
        HttpRequest.Builder b = HttpRequest.newBuilder(URI.create(props.baseApiUrl() + path)).timeout(Duration.ofSeconds(5)).header("Content-Type", "application/json");
        b = body == null ? b.method(method, HttpRequest.BodyPublishers.noBody()) : b.method(method, HttpRequest.BodyPublishers.ofString(body));
        try {
            HttpResponse<String> r = http.send(b.build(), HttpResponse.BodyHandlers.ofString());
            return JSON.readTree(r.body());
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException("调用底座接口被中断 " + path, e);
        } catch (Exception e) {
            throw new IllegalStateException("调用底座接口失败 " + path + "：" + e.getMessage(), e);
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
