package com.marketpilot.agentadapter.degrade;

import org.springframework.boot.context.properties.ConfigurationProperties;

// 一键降级的配置（application.yml 的 agent.degrade.*）
//   maxSeconds：一次降级最长多久，到点自动恢复（默认 300 秒）
//   baseApiUrl：底座应用的地址，回读时用它做探测抽奖
//   probeActivityId：回读时探测抽奖用的活动；降级检查在抽奖入口第一步，活动编号只是让请求合法
//   nacosUrl / nacosGroup：底座的 DCC 开关存在 Nacos 配置中心（dataId = 开关名），降级 / 恢复直接改这里的 degradeSwitch
@ConfigurationProperties(prefix = "agent.degrade")
public record DegradeProperties(int maxSeconds, String baseApiUrl, long probeActivityId, String nacosUrl, String nacosGroup) {}
