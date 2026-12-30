package com.marketpilot.agentadapter.degrade;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import com.sun.net.httpserver.HttpServer;
import java.net.InetSocketAddress;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

// 降级开关的写入：直接调 Nacos 配置中心的 OpenAPI（POST /nacos/v1/cs/configs），不再经过底座的 DCC 接口
class BaseDccSwitchTest {

    private HttpServer nacos;
    private final List<Map<String, String>> published = new ArrayList<>();
    private volatile int status = 200;
    private volatile String body = "true";

    @BeforeEach
    void start() throws Exception {
        nacos = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        nacos.createContext("/nacos/v1/cs/configs", ex -> {
            String form = new String(ex.getRequestBody().readAllBytes(), StandardCharsets.UTF_8);
            Map<String, String> params = new TreeMap<>();
            params.put("_method", ex.getRequestMethod());
            params.put("_contentType", ex.getRequestHeaders().getFirst("Content-Type"));
            for (String kv : form.split("&")) {
                String[] p = kv.split("=", 2);
                params.put(URLDecoder.decode(p[0], StandardCharsets.UTF_8), URLDecoder.decode(p[1], StandardCharsets.UTF_8));
            }
            published.add(params);
            byte[] out = body.getBytes(StandardCharsets.UTF_8);
            ex.sendResponseHeaders(status, out.length);
            ex.getResponseBody().write(out);
            ex.close();
        });
        nacos.start();
    }

    @AfterEach
    void stop() {
        nacos.stop(0);
    }

    private BaseDccSwitch sw() {
        String url = "http://127.0.0.1:" + nacos.getAddress().getPort();
        return new BaseDccSwitch(new DegradeProperties(300, "http://127.0.0.1:1", 100301, url, "BIG_MARKET_DCC"));
    }

    @Test
    void 打开降级写入degradeSwitch等于open() {
        sw().set(true);
        assertEquals(1, published.size());
        Map<String, String> p = published.get(0);
        assertEquals("POST", p.get("_method"));
        assertTrue(p.get("_contentType").startsWith("application/x-www-form-urlencoded"));
        assertEquals("degradeSwitch", p.get("dataId"));
        assertEquals("BIG_MARKET_DCC", p.get("group"));
        assertEquals("open", p.get("content"));
        assertEquals("text", p.get("type"));
    }

    @Test
    void 恢复写入close() {
        sw().set(false);
        assertEquals("close", published.get(0).get("content"));
    }

    @Test
    void Nacos返回false时报错() {
        body = "false";
        IllegalStateException e = assertThrows(IllegalStateException.class, () -> sw().set(true));
        assertTrue(e.getMessage().contains("Nacos"), e.getMessage());
    }

    @Test
    void Nacos返回非200时报错() {
        status = 403;
        body = "user not found!";
        IllegalStateException e = assertThrows(IllegalStateException.class, () -> sw().set(true));
        assertTrue(e.getMessage().contains("403"), e.getMessage());
    }
}
