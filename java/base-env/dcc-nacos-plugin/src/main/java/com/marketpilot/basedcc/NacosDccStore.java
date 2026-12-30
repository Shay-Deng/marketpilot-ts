package com.marketpilot.basedcc;

import com.alibaba.nacos.api.config.ConfigService;
import com.alibaba.nacos.api.config.listener.AbstractListener;
import com.alibaba.nacos.api.exception.NacosException;
import java.util.function.Consumer;

// 开关存到 Nacos 配置中心：dataId = 开关名（degradeSwitch / rateLimiterSwitch），group 固定（默认 BIG_MARKET_DCC），内容就是开关值。
// 一个开关一个 dataId，对应原来 Zookeeper 里 /big-market-dcc/config 下一个开关一个节点；
// 不合成一个 properties 文件，免得两个开关的修改互相覆盖。
public class NacosDccStore implements DccStore {

    // 读配置的超时，和底座启动时读 ZK 的量级一致；读不到直接让启动失败，不带着未知开关值起来
    private static final long READ_TIMEOUT_MS = 3000;

    private final ConfigService configService;
    private final String group;

    public NacosDccStore(ConfigService configService, String group) {
        this.configService = configService;
        this.group = group;
    }

    @Override
    public String get(String key) {
        try {
            return configService.getConfig(key, group, READ_TIMEOUT_MS);
        } catch (NacosException e) {
            throw new IllegalStateException("读取 Nacos 动态开关失败 dataId=" + key + " group=" + group, e);
        }
    }

    @Override
    public void publish(String key, String value) {
        try {
            if (!configService.publishConfig(key, group, value)) {
                throw new IllegalStateException("Nacos 拒绝写入动态开关 dataId=" + key + " group=" + group);
            }
        } catch (NacosException e) {
            throw new IllegalStateException("写入 Nacos 动态开关失败 dataId=" + key + " group=" + group, e);
        }
    }

    @Override
    public void listen(String key, Consumer<String> onChange) {
        try {
            // Nacos 2.x 客户端和服务端之间是 gRPC 长连接，配置一改服务端主动推送，回调在 Nacos 客户端的线程里执行
            configService.addListener(key, group, new AbstractListener() {
                @Override
                public void receiveConfigInfo(String configInfo) {
                    onChange.accept(configInfo);
                }
            });
        } catch (NacosException e) {
            throw new IllegalStateException("订阅 Nacos 动态开关失败 dataId=" + key + " group=" + group, e);
        }
    }
}
