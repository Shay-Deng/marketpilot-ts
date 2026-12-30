package com.marketpilot.basedcc;

import com.alibaba.nacos.api.NacosFactory;
import com.alibaba.nacos.api.PropertyKeyConst;
import com.alibaba.nacos.api.exception.NacosException;
import java.util.Properties;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.core.env.Environment;

// 插件入口：底座启动时经 META-INF/spring.factories 自动装配。
// 配置（底座启动脚本里用 -D 传入）：
//   marketpilot.dcc.nacos.enabled=true        打开
//   marketpilot.dcc.nacos.server-addr         Nacos 地址，如 nacos:8848
//   marketpilot.dcc.nacos.group               开关所在的组，默认 BIG_MARKET_DCC
//   marketpilot.dcc.nacos.namespace           命名空间，默认 public
//   marketpilot.dcc.nacos.username / password Nacos 开了鉴权时填
// 必须同时关掉底座自带的 Zookeeper 版 DCC（zookeeper.sdk.config.enable=false），两套同时开会争着改同一个字段。
@Configuration(proxyBeanMethods = false)
@ConditionalOnProperty(prefix = "marketpilot.dcc.nacos", name = "enabled", havingValue = "true")
public class NacosDccAutoConfiguration {

    static final String DEFAULT_GROUP = "BIG_MARKET_DCC";

    // BeanPostProcessor 要用 static 方法注册，否则它会被提前实例化、拿不到完整的容器
    @Bean
    public static DccValueBeanPostProcessor nacosDccValueBeanPostProcessor(Environment env) throws NacosException {
        if ("true".equalsIgnoreCase(env.getProperty("zookeeper.sdk.config.enable"))) {
            throw new IllegalStateException("Nacos 版 DCC 和底座自带的 Zookeeper 版 DCC 不能同时打开：请设置 -Dzookeeper.sdk.config.enable=false");
        }
        String serverAddr = env.getProperty("marketpilot.dcc.nacos.server-addr");
        if (serverAddr == null || serverAddr.trim().isEmpty()) {
            throw new IllegalStateException("缺少 marketpilot.dcc.nacos.server-addr");
        }
        Properties props = new Properties();
        props.setProperty(PropertyKeyConst.SERVER_ADDR, serverAddr);
        putIfPresent(props, PropertyKeyConst.NAMESPACE, env.getProperty("marketpilot.dcc.nacos.namespace"));
        putIfPresent(props, PropertyKeyConst.USERNAME, env.getProperty("marketpilot.dcc.nacos.username"));
        putIfPresent(props, PropertyKeyConst.PASSWORD, env.getProperty("marketpilot.dcc.nacos.password"));
        String group = env.getProperty("marketpilot.dcc.nacos.group", DEFAULT_GROUP);
        return new DccValueBeanPostProcessor(new NacosDccStore(NacosFactory.createConfigService(props), group));
    }

    private static void putIfPresent(Properties props, String key, String value) {
        if (value != null && !value.trim().isEmpty()) {
            props.setProperty(key, value);
        }
    }
}
