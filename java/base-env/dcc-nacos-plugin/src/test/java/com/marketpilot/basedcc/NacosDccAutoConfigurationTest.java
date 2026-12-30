package com.marketpilot.basedcc;

import static org.assertj.core.api.Assertions.assertThat;

import org.junit.jupiter.api.Test;
import org.springframework.boot.autoconfigure.AutoConfigurations;
import org.springframework.boot.test.context.runner.ApplicationContextRunner;

class NacosDccAutoConfigurationTest {

    private final ApplicationContextRunner runner = new ApplicationContextRunner()
            .withConfiguration(AutoConfigurations.of(NacosDccAutoConfiguration.class));

    @Test
    void 没打开开关时不生效() {
        runner.run(ctx -> assertThat(ctx).doesNotHaveBean(DccValueBeanPostProcessor.class));
    }

    @Test
    void 和底座自带的Zookeeper版DCC同时打开时拒绝启动() {
        runner.withPropertyValues(
                        "marketpilot.dcc.nacos.enabled=true",
                        "marketpilot.dcc.nacos.server-addr=127.0.0.1:1",
                        "zookeeper.sdk.config.enable=true")
                .run(ctx -> {
                    assertThat(ctx).hasFailed();
                    assertThat(ctx.getStartupFailure()).hasRootCauseMessage(
                            "Nacos 版 DCC 和底座自带的 Zookeeper 版 DCC 不能同时打开：请设置 -Dzookeeper.sdk.config.enable=false");
                });
    }

    @Test
    void 打开了但没给Nacos地址时拒绝启动() {
        runner.withPropertyValues("marketpilot.dcc.nacos.enabled=true")
                .run(ctx -> {
                    assertThat(ctx).hasFailed();
                    assertThat(ctx.getStartupFailure()).hasRootCauseMessage("缺少 marketpilot.dcc.nacos.server-addr");
                });
    }
}
