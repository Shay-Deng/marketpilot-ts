package com.marketpilot.agentadapter.degrade;

import org.springframework.boot.context.properties.ConfigurationProperties;

// 一键降级的配置（application.yml 的 agent.degrade.*）
//   maxSeconds：一次降级最长多久，到点自动恢复（默认 300 秒）
//   baseApiUrl：底座应用的地址，降级 / 恢复调底座自带的 DCC 接口
//   probeActivityId：回读时探测抽奖用的活动；降级检查在抽奖入口第一步，活动编号只是让请求合法
@ConfigurationProperties(prefix = "agent.degrade")
public record DegradeProperties(int maxSeconds, String baseApiUrl, long probeActivityId) {}
