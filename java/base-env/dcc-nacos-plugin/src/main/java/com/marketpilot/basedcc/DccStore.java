package com.marketpilot.basedcc;

import java.util.function.Consumer;

// 动态开关的存储：一个开关一个 key，值是字符串（底座里是 open / close）。
// 生产实现是 Nacos 配置中心（NacosDccStore），单元测试用内存替身。
public interface DccStore {

    // 读当前值；配置中心里没有这个 key 时返回 null
    String get(String key);

    // 写入（新建或覆盖）
    void publish(String key, String value);

    // 订阅变更：值被修改后回调新值
    void listen(String key, Consumer<String> onChange);
}
