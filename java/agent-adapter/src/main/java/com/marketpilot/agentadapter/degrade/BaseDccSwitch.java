package com.marketpilot.agentadapter.degrade;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.net.URI;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.HexFormat;
import java.util.concurrent.ThreadLocalRandom;
import org.springframework.stereotype.Component;

// 底座自带的降级开关（不改底座任何代码）：
//   写：开关存在 Nacos 配置中心（dataId=degradeSwitch，group 见配置），直接调 Nacos 的 OpenAPI 改值；
//       底座进程里的 DCC 插件（java/base-env/dcc-nacos-plugin）收到 Nacos 推送后更新抽奖接口里的 degradeSwitch 字段。
//       底座自己的 DCC 接口 /api/v1/raffle/dcc/update_config 只会写 Zookeeper，Zookeeper 已撤掉，不再用它
//   回读：用一个没有账户的探测用户调一次抽奖。抽奖入口第一步就检查降级开关，降级时直接返回 0004「活动已降级」；
//       不降级时会在额度检查那一步被拦下（账户不存在），两种情况都不写任何数据
// Nacos 和底座接口都只在内网：Nacos 没有对外端口，公网的白名单（deploy/showcase.caddy）也不放行 dcc 接口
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
        // Nacos 发布配置：POST /nacos/v1/cs/configs，表单参数；成功时响应体是 true
        String form = "dataId=degradeSwitch&group=" + enc(props.nacosGroup()) + "&content=" + (open ? "open" : "close") + "&type=text";
        HttpRequest req = HttpRequest.newBuilder(URI.create(props.nacosUrl() + "/nacos/v1/cs/configs"))
                .timeout(Duration.ofSeconds(5))
                .header("Content-Type", "application/x-www-form-urlencoded")
                .POST(HttpRequest.BodyPublishers.ofString(form))
                .build();
        HttpResponse<String> r;
        try {
            r = http.send(req, HttpResponse.BodyHandlers.ofString());
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException("修改降级开关被中断", e);
        } catch (Exception e) {
            throw new IllegalStateException("连不上 Nacos，修改降级开关失败：" + e.getMessage(), e);
        }
        if (r.statusCode() != 200 || !"true".equals(r.body().trim())) {
            throw new IllegalStateException("Nacos 拒绝修改降级开关：HTTP " + r.statusCode() + " " + r.body());
        }
    }

    private static String enc(String s) {
        return URLEncoder.encode(s, StandardCharsets.UTF_8);
    }

    @Override
    public boolean awaitDegraded(boolean expected) {
        // Nacos 2.x 用长连接把变更推给底座，一般一秒内生效；最多等 3 秒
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
