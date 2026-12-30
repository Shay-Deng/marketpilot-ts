package com.marketpilot.basedcc;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertSame;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import cn.bugstack.types.annotations.DCCValue;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.function.Consumer;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.aop.framework.ProxyFactory;
import org.springframework.aop.support.AopUtils;

class DccValueBeanPostProcessorTest {

    // 内存里的配置中心替身：记录发布动作和监听器，测试里手动触发变更
    static class FakeStore implements DccStore {
        final Map<String, String> values = new HashMap<>();
        final List<String> published = new ArrayList<>();
        final Map<String, List<Consumer<String>>> listeners = new HashMap<>();

        @Override
        public String get(String key) {
            return values.get(key);
        }

        @Override
        public void publish(String key, String value) {
            published.add(key + "=" + value);
            values.put(key, value);
        }

        @Override
        public void listen(String key, Consumer<String> onChange) {
            listeners.computeIfAbsent(key, k -> new ArrayList<>()).add(onChange);
        }

        // 模拟在 Nacos 控制台或 OpenAPI 改了值
        void change(String key, String value) {
            values.put(key, value);
            listeners.getOrDefault(key, new ArrayList<>()).forEach(l -> l.accept(value));
        }
    }

    // 和底座 RaffleActivityController / RateLimiterAOP 一样：private String 字段 + "key:默认值"
    public static class SwitchHolder {
        @DCCValue("degradeSwitch:close")
        private String degradeSwitch;

        public String degradeSwitch() {
            return degradeSwitch;
        }
    }

    public static class AnotherHolder {
        @DCCValue("degradeSwitch:close")
        private String degradeSwitch;
        private String untouched = "keep";

        public String degradeSwitch() {
            return degradeSwitch;
        }

        public String untouched() {
            return untouched;
        }
    }

    public static class NoDefaultHolder {
        @DCCValue("someSwitch")
        private String someSwitch;

        public String someSwitch() {
            return someSwitch;
        }
    }

    public static class BlankHolder {
        @DCCValue("")
        private String broken;
    }

    private FakeStore store;
    private DccValueBeanPostProcessor processor;

    @BeforeEach
    void setUp() {
        store = new FakeStore();
        processor = new DccValueBeanPostProcessor(store);
    }

    @Test
    void 配置中心没有这个开关时写入默认值并设置字段() {
        SwitchHolder holder = new SwitchHolder();
        processor.postProcessAfterInitialization(holder, "holder");
        assertEquals("close", holder.degradeSwitch());
        assertEquals(java.util.Collections.singletonList("degradeSwitch=close"), store.published);
    }

    @Test
    void 配置中心已有值时以它为准且不覆盖() {
        store.values.put("degradeSwitch", "open");
        SwitchHolder holder = new SwitchHolder();
        processor.postProcessAfterInitialization(holder, "holder");
        assertEquals("open", holder.degradeSwitch());
        assertTrue(store.published.isEmpty());
    }

    @Test
    void 配置变更推送后字段跟着变() {
        SwitchHolder holder = new SwitchHolder();
        processor.postProcessAfterInitialization(holder, "holder");
        store.change("degradeSwitch", "open");
        assertEquals("open", holder.degradeSwitch());
        store.change("degradeSwitch", "close");
        assertEquals("close", holder.degradeSwitch());
    }

    @Test
    void AOP代理对象改的是目标对象的字段() {
        SwitchHolder target = new SwitchHolder();
        ProxyFactory pf = new ProxyFactory(target);
        pf.setProxyTargetClass(true);
        Object proxy = pf.getProxy();
        assertTrue(AopUtils.isAopProxy(proxy));

        Object returned = processor.postProcessAfterInitialization(proxy, "proxied");
        assertSame(proxy, returned);
        assertEquals("close", target.degradeSwitch());
        store.change("degradeSwitch", "open");
        assertEquals("open", target.degradeSwitch());
    }

    @Test
    void 两个Bean用同一个开关时都会更新且只注册一次监听() {
        SwitchHolder a = new SwitchHolder();
        AnotherHolder b = new AnotherHolder();
        processor.postProcessAfterInitialization(a, "a");
        processor.postProcessAfterInitialization(b, "b");
        assertEquals(1, store.listeners.get("degradeSwitch").size());
        store.change("degradeSwitch", "open");
        assertEquals("open", a.degradeSwitch());
        assertEquals("open", b.degradeSwitch());
        assertEquals("keep", b.untouched());
    }

    @Test
    void 没有默认值且配置中心也没有时字段保持null且不写入() {
        NoDefaultHolder holder = new NoDefaultHolder();
        processor.postProcessAfterInitialization(holder, "holder");
        assertNull(holder.someSwitch());
        assertTrue(store.published.isEmpty());
        store.change("someSwitch", "open");
        assertEquals("open", holder.someSwitch());
    }

    @Test
    void 注解没写开关名时启动失败() {
        assertThrows(IllegalStateException.class, () -> processor.postProcessAfterInitialization(new BlankHolder(), "blank"));
    }

    @Test
    void 没有注解的Bean原样返回() {
        Object plain = new Object();
        assertSame(plain, processor.postProcessAfterInitialization(plain, "plain"));
        assertTrue(store.published.isEmpty());
        assertTrue(store.listeners.isEmpty());
    }
}
