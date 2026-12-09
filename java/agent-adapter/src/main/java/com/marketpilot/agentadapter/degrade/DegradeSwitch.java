package com.marketpilot.agentadapter.degrade;

// 底座的降级开关：写开关、回读开关是否真的生效。单测用内存里的假实现
public interface DegradeSwitch {

    // 打开（true）或关闭（false）降级；失败抛异常
    void set(boolean open);

    // 等开关在底座里生效：最多等几秒，看探测抽奖是否返回（或不再返回）"活动已降级"；到了期望状态返回 true
    boolean awaitDegraded(boolean expected);
}
