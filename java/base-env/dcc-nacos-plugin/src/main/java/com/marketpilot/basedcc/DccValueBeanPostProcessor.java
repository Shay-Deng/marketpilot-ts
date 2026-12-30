package com.marketpilot.basedcc;

import java.lang.annotation.Annotation;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.aop.framework.AopProxyUtils;
import org.springframework.aop.support.AopUtils;
import org.springframework.beans.factory.config.BeanPostProcessor;

// 接管底座的 @DCCValue 字段，行为对齐底座自带的 DCCValueBeanFactory（Zookeeper 版），只是存储换成 DccStore：
//   1. 每个 Bean 初始化后扫描字段，找带 @DCCValue("开关名:默认值") 的
//   2. 配置中心里有这个开关 → 用它的值；没有 → 写入默认值，字段设成默认值
//      （底座原版建 ZK 节点时没写数据，Curator 会把客户端 IP 当值写进去，所以原来要靠 zk-init 预置；这里显式写默认值，不再需要）
//   3. 每个开关只订阅一次，值一变，把所有用到这个开关的字段一起改掉
// 注解按类名识别（cn.bugstack.types.annotations.DCCValue），插件编译时不依赖底座 jar。
public class DccValueBeanPostProcessor implements BeanPostProcessor {

    static final String DCC_VALUE_ANNOTATION = "cn.bugstack.types.annotations.DCCValue";
    private static final Logger log = LoggerFactory.getLogger(DccValueBeanPostProcessor.class);

    // 一个字段绑定：哪个对象的哪个字段
    private static final class Binding {
        final Object target;
        final Field field;

        Binding(Object target, Field field) {
            this.target = target;
            this.field = field;
        }
    }

    private final DccStore store;
    // 开关名 → 用到它的所有字段；监听回调在 Nacos 线程里遍历，所以用并发容器
    private final Map<String, List<Binding>> bindings = new ConcurrentHashMap<>();

    public DccValueBeanPostProcessor(DccStore store) {
        this.store = store;
    }

    @Override
    public Object postProcessAfterInitialization(Object bean, String beanName) {
        // AOP 代理：注解在目标类上，字段也要改目标对象的（同底座原版）
        Class<?> targetClass = bean.getClass();
        Object targetObject = bean;
        if (AopUtils.isAopProxy(bean)) {
            targetClass = AopUtils.getTargetClass(bean);
            Object singleton = AopProxyUtils.getSingletonTarget(bean);
            if (singleton != null) {
                targetObject = singleton;
            }
        }

        for (Field field : targetClass.getDeclaredFields()) {
            String spec = dccValueOf(field);
            if (spec == null) {
                continue;
            }
            if (spec.trim().isEmpty()) {
                throw new IllegalStateException(beanName + "." + field.getName() + " 的 @DCCValue 没写开关名，格式是「开关名:默认值」");
            }
            String[] parts = spec.split(":");
            String key = parts[0].trim();
            String defaultValue = parts.length == 2 ? parts[1] : null;

            String current = store.get(key);
            if (current == null || current.trim().isEmpty()) {
                if (defaultValue != null && !defaultValue.trim().isEmpty()) {
                    // 多个实例同时启动可能都写一次默认值，写的是同一个值，无害；人工拨过的开关此时已经存在，不会被覆盖
                    store.publish(key, defaultValue);
                    setField(targetObject, field, defaultValue);
                    log.info("DCC(Nacos) 开关 {} 不存在，写入默认值 {}，字段 {}.{}", key, defaultValue, targetClass.getSimpleName(), field.getName());
                }
            } else {
                setField(targetObject, field, current);
                log.info("DCC(Nacos) 开关 {} = {}，字段 {}.{}", key, current, targetClass.getSimpleName(), field.getName());
            }
            bind(key, new Binding(targetObject, field));
        }
        return bean;
    }

    private void bind(String key, Binding binding) {
        boolean[] first = {false};
        List<Binding> list = bindings.computeIfAbsent(key, k -> {
            first[0] = true;
            return new CopyOnWriteArrayList<>();
        });
        list.add(binding);
        if (first[0]) {
            store.listen(key, value -> onChange(key, value));
        }
    }

    private void onChange(String key, String value) {
        // 配置被删掉时 Nacos 推送 null：字段保持原值，不在运行中把开关清空（底座原版也只处理“节点值被修改”）
        if (value == null) {
            log.warn("DCC(Nacos) 开关 {} 被删除，字段保持原值", key);
            return;
        }
        for (Binding b : bindings.getOrDefault(key, new CopyOnWriteArrayList<>())) {
            setField(b.target, b.field, value);
        }
        log.info("DCC(Nacos) 开关 {} 变更为 {}", key, value);
    }

    // 读字段上 @DCCValue 的 value()；没有这个注解返回 null
    private static String dccValueOf(Field field) {
        for (Annotation a : field.getAnnotations()) {
            if (DCC_VALUE_ANNOTATION.equals(a.annotationType().getName())) {
                try {
                    Method value = a.annotationType().getMethod("value");
                    return String.valueOf(value.invoke(a));
                } catch (ReflectiveOperationException e) {
                    throw new IllegalStateException("读取 @DCCValue 失败：" + field, e);
                }
            }
        }
        return null;
    }

    private static void setField(Object target, Field field, String value) {
        try {
            field.setAccessible(true);
            field.set(target, value);
        } catch (IllegalAccessException e) {
            throw new IllegalStateException("设置 DCC 字段失败：" + field, e);
        }
    }
}
