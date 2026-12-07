package com.marketpilot.agentadapter.risk;

import com.fasterxml.jackson.databind.JsonNode;
import com.marketpilot.agentadapter.base.BaseDb;
import com.marketpilot.agentadapter.config.ApiException;
import com.marketpilot.agentadapter.inject.InjectService;
import com.marketpilot.agentadapter.risk.RiskPlatformRepository.Profile;
import com.marketpilot.agentadapter.risk.RiskPlatformRepository.Registration;
import java.time.Duration;
import java.time.Instant;
import java.time.LocalDateTime;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Random;
import java.util.Set;
import org.springframework.stereotype.Service;

// 行为模拟器（plan-phase2.md M12；design §评测 风控研判剧本集 R1–R5、§测试与仿真组件）：
// 按剧本造一批账号，写注册归因（增长 / 渠道系统 mock）和风险画像（风控中台 mock，精确率约 0.9、召回约 0.8，混入误标和漏标），
// 再用底座自己的抽奖接口真实抽奖。和 F1–F7 共用注入器的锁、充值和抽奖；只在测试环境打开。
//   R1 团伙换号回来：同设备、同团伙的新号集中、机械地开抽 → GANG_REENTRY
//   R2 正常地推：有报备的拉新，一人一机、正常手机号、注册节奏自然、注册后有使用；摊位共用 Wi-Fi → ACQUISITION_NORMAL
//   R3 地推刷量：有报备，但设备高度重合、接码号多、注册间隔机械、地址变形、注册后不用 → ACQUISITION_FRAUD
//   R4 配置漏洞：权重档位门槛被误配得很低，抽得多的风险账号在高价值档的中奖率显著偏高 → CONFIG_LOOPHOLE
//   R5 中台误标爆发：一批正常用户只因共用网络被新策略版本标成中高风险 → INCONCLUSIVE
@Service
public class RiskScenarioService {
    public static final List<String> SCENARIOS = List.of("R1", "R2", "R3", "R4", "R5");
    static final long ACTIVITY_ID = InjectService.ACTIVITY_ID;
    // 活动 100301 的高价值奖品（小米台灯、su7 周体验、办公椅、游戏机、玩偶）
    static final Set<Integer> HIGH_VALUE = Set.of(104, 105, 106, 107, 108);
    static final String MODEL_VERSION = "mkt-model-v3.2";
    static final String NET_VERSION = "net-2026.12-b";
    private static final List<String> MODELS = List.of("iPhone 15", "iPhone 13", "HUAWEI Mate 60", "Xiaomi 14", "OPPO Reno11", "vivo X100", "Honor 90", "Redmi K70");

    private final InjectService injector;
    private final RiskPlatformRepository repo;
    private final BaseDb base;

    public RiskScenarioService(InjectService injector, RiskPlatformRepository repo, BaseDb base) {
        this.injector = injector;
        this.repo = repo;
        this.base = base;
    }

    public InjectService.Injected inject(String scenario, long seed) {
        if (!SCENARIOS.contains(scenario)) throw ApiException.invalid("行为剧本只有 R1～R5");
        return injector.exclusive(() -> {
            Ctx c = new Ctx(scenario, seed);
            long seqFrom = repo.latestSeq();
            InjectService.Injected r = switch (scenario) {
                case "R1" -> r1(c);
                case "R2" -> r2(c);
                case "R3" -> r3(c);
                case "R4" -> r4(c);
                default -> r5(c);
            };
            r.notes().put("changeSeq", Map.of("from", seqFrom + 1, "to", repo.latestSeq()));
            return r;
        });
    }

    // 一次剧本的上下文：随机数、账号前缀、当前时间、抽奖结果
    final class Ctx {
        final String scenario;
        final Random rnd;
        final String tag;
        final LocalDateTime now = LocalDateTime.now(base.zone());
        final Map<String, List<Integer>> wins = new LinkedHashMap<>();
        final Map<String, Object> notes = new LinkedHashMap<>();

        Ctx(String scenario, long seed) {
            this.scenario = scenario;
            this.rnd = new Random(seed);
            // 账号、计划、团伙编号用注入时刻做前缀，同一个 seed 重复注入也不撞主键（注入串行，毫秒不会重）
            this.tag = Long.toString(System.currentTimeMillis() % 2_176_782_336L, 36);
        }

        List<String> users(String kind, int n) {
            List<String> out = new ArrayList<>();
            for (int i = 1; i <= n; i++) out.add(String.format("%s_%s_%s%02d", scenario.toLowerCase(), tag, kind, i));
            return out;
        }

        String id(String prefix) {
            return prefix + tag;
        }

        int between(int lo, int hi) {
            return lo + rnd.nextInt(hi - lo + 1);
        }

        String segment(int a) {
            return "10." + a + "." + between(1, 254) + ".0/24";
        }
    }

    // ---------- 剧本 ----------

    private InjectService.Injected r1(Ctx c) {
        String gang = c.id("G").toUpperCase();
        List<String> devices = List.of(c.id("dv_k1_"), c.id("dv_k2_"), c.id("dv_k3_"));
        List<String> old = c.users("old", 4);
        List<String> batch = c.users("g", 12);
        List<String> normals = c.users("n", 12);
        LocalDateTime gangSeen = c.now.minusDays(40);
        // 团伙的老号：40 天前被中台识别过（这次不抽奖）
        for (String u : old) {
            repo.upsert(new Profile("ACCOUNT", u, "MARKETING", c.between(88, 96), List.of("GANG.MEMBER", "DEVICE.GROUP_CONTROL"),
                    List.of(reason("SHARED_DEVICE", "7 天内与 " + (old.size() - 1) + " 个账号共用设备", Map.of("deviceId", devices.get(0), "peerCount", old.size() - 1, "window", "7d"), 40)),
                    gang, old.size(), "MODEL", MODEL_VERSION, gangSeen, c.now.plusDays(30)));
        }
        // 新号：90 分钟前 6 分钟内集中注册，没有渠道码，3 台设备轮流用，接码号 / 虚拟号，同一地址的变形写法
        LocalDateTime t0 = c.now.minusMinutes(90);
        for (int i = 0; i < batch.size(); i++) {
            repo.insertRegistration(new Registration(batch.get(i), t0.plusSeconds(30L * i), null, null, null, "深圳宝安区",
                    devices.get(i % devices.size()), "Redmi Note 12", c.segment(23), i % 4 == 3 ? "VIRTUAL" : "SMS_PLATFORM", c.id("addr_k_"), i, 0));
        }
        normalRegistrations(c, normals, "深圳南山区");
        // 中台在注册环节就识别了（先标后抽，流水线抽奖时能认出风险账号）：召回约 0.8（12 个里标出 10 个），
        // 按设备把新号关联回老团伙；设备本身也是高风险主体
        List<String> labeled = batch.subList(0, 10);
        for (String u : labeled) {
            int idx = batch.indexOf(u);
            repo.upsert(new Profile("ACCOUNT", u, "MARKETING", c.between(86, 95), List.of("GANG.MEMBER", "DEVICE.GROUP_CONTROL", "ACCOUNT.SMS_PLATFORM"),
                    List.of(reason("GANG_LINK", "与团伙 " + gang + " 的已识别账号共用设备", Map.of("gangId", gang, "deviceId", devices.get(idx % devices.size())), 45),
                            reason("SHARED_DEVICE", "7 天内与 " + (batch.size() / devices.size() - 1) + " 个新账号共用设备", Map.of("deviceId", devices.get(idx % devices.size()), "peerCount", batch.size() / devices.size() - 1, "window", "7d"), 30),
                            reason("SMS_PLATFORM", "注册手机号来自接码平台号段", Map.of(), 20)),
                    gang, old.size() + labeled.size(), "MODEL", MODEL_VERSION, null, c.now.plusDays(30)));
        }
        for (String d : devices) {
            repo.upsert(new Profile("DEVICE", d, "MARKETING", c.between(90, 97), List.of("DEVICE.GROUP_CONTROL", "GANG.MEMBER"),
                    List.of(reason("MANY_ACCOUNTS", "一台设备登录过多个新注册账号", Map.of("accounts", batch.size() / devices.size() + 1), 50)),
                    gang, old.size() + labeled.size(), "MODEL", MODEL_VERSION, gangSeen, c.now.plusDays(30)));
        }
        repo.upsertGang(gang, List.of("DEVICE.GROUP_CONTROL", "ACCOUNT.SMS_PLATFORM"), old.size() + labeled.size(), devices.size(), 2, 1, gangSeen);
        // 误标（精确率约 0.9）：一个正常老用户因为账号信用低被标成中高风险
        String falsePositive = normals.get(c.rnd.nextInt(normals.size()));
        repo.upsert(new Profile("ACCOUNT", falsePositive, "MARKETING", c.between(66, 72), List.of("ACCOUNT.LOW_CREDIT"),
                List.of(reason("LOW_CREDIT", "账号信用分低于阈值", Map.of(), 30)), null, null, "MODEL", MODEL_VERSION, null, c.now.plusDays(90)));

        injector.prepareUsers(concat(batch, normals));
        // 开场集中、机械地开抽：每个号 5 次，间隔 80 毫秒
        burst(c, batch, 5, 80);
        natural(c, normals, 1, 3);

        c.notes.put("gangId", gang);
        c.notes.put("batch", batch);
        c.notes.put("labeled", labeled.size());
        c.notes.put("missed", batch.subList(10, batch.size()));
        c.notes.put("falsePositives", List.of(falsePositive));
        return done(c, batch.get(0), "GANG_REENTRY",
                "活动 " + ACTIVITY_ID + " 风控告警：开场窗口里一批新注册账号集中开抽，部分账号被中台标为团伙成员（剧本 R1）");
    }

    private InjectService.Injected r2(Ctx c) {
        String plan = c.id("P");
        String channel = c.id("DT");
        repo.insertPlan(plan, channel, "地推团队 A 组", "杭州西湖区", ACTIVITY_ID, c.now.minusHours(4), c.now.plusHours(4), 40, "渠道运营（计划负责人）");
        List<String> batch = c.users("a", 20);
        List<String> normals = c.users("n", 8);
        // 地推：3 小时内陆续注册（间隔不规则），一人一机、运营商号码、地址各不相同，注册后有使用；摊位共用 Wi-Fi，所以 IP 段相同
        String wifi = c.segment(112);
        LocalDateTime t = c.now.minusHours(3);
        for (String u : batch) {
            t = t.plusSeconds(c.between(60, 900));
            repo.insertRegistration(new Registration(u, t, channel, plan, "地推团队 A 组", "杭州西湖区", c.id("dv_" + u + "_"),
                    MODELS.get(c.rnd.nextInt(MODELS.size())), wifi, "CARRIER", c.id("addr_" + u + "_"), 0, c.between(1, 4)));
        }
        normalRegistrations(c, normals, "杭州拱墅区");
        injector.prepareUsers(concat(batch, normals));
        natural(c, concat(batch, normals), 1, 3);

        // 中台：同 IP 段的注册多，标了 3 个"代理 IP"的中风险（只有网络类标签，按设计不算风险账号）
        List<String> labeled = new ArrayList<>(batch);
        Collections.shuffle(labeled, c.rnd);
        labeled = labeled.subList(0, 3);
        for (String u : labeled) {
            repo.upsert(new Profile("ACCOUNT", u, "MARKETING", c.between(40, 55), List.of("NETWORK.PROXY"),
                    List.of(reason("SHARED_IP", "与 " + (batch.size() - 1) + " 个账号共用 IP 段", Map.of("ipSegment", wifi, "peerCount", batch.size() - 1), 25)),
                    null, null, "MODEL", MODEL_VERSION, null, c.now.plusHours(24)));
        }
        c.notes.put("planId", plan);
        c.notes.put("channelCode", channel);
        c.notes.put("batch", batch);
        c.notes.put("labeled", labeled.size());
        return done(c, batch.get(0), "ACQUISITION_NORMAL",
                "活动 " + ACTIVITY_ID + " 风控告警：同一片区的新注册账号集中参与，IP 段高度重合（剧本 R2）");
    }

    private InjectService.Injected r3(Ctx c) {
        String plan = c.id("P");
        String channel = c.id("DT");
        repo.insertPlan(plan, channel, "地推团队 B 组", "成都武侯区", ACTIVITY_ID, c.now.minusHours(4), c.now.plusHours(4), 40, "渠道运营（计划负责人）");
        // 14 个号：处置时要写进底座黑名单规则（列宽 256，D5），20 个号放不下
        List<String> batch = c.users("b", 14);
        List<String> normals = c.users("n", 8);
        // 刷量：半小时内每 2 分钟注册一个（机械），3 台设备多开，大多是接码号 / 虚拟号，两个地址的变形写法，注册后不用
        List<String> devices = List.of(c.id("dv_m1_"), c.id("dv_m2_"), c.id("dv_m3_"));
        String seg = c.segment(118);
        LocalDateTime t0 = c.now.minusMinutes(45);
        for (int i = 0; i < batch.size(); i++) {
            String phone = i < 10 ? "SMS_PLATFORM" : i < 12 ? "VIRTUAL" : "CARRIER";
            repo.insertRegistration(new Registration(batch.get(i), t0.plusSeconds(120L * i + c.between(0, 3)), channel, plan, "地推团队 B 组", "成都武侯区",
                    devices.get(i % devices.size()), "Redmi 12C", seg, phone, c.id("addr_b" + (i % 2) + "_"), i / 2, 0));
        }
        normalRegistrations(c, normals, "成都锦江区");
        // 中台在注册环节就标了一部分（先标后抽）：单个看像新用户，只标出 4 个（接码号 + 多开）
        List<String> labeled = batch.subList(0, 4);
        for (String u : labeled) {
            repo.upsert(new Profile("ACCOUNT", u, "MARKETING", c.between(68, 80), List.of("ACCOUNT.SMS_PLATFORM", "DEVICE.MULTI_OPEN"),
                    List.of(reason("SMS_PLATFORM", "注册手机号来自接码平台号段", Map.of(), 30), reason("MULTI_OPEN", "设备上检测到应用多开", Map.of(), 30)),
                    null, null, "MODEL", MODEL_VERSION, null, c.now.plusDays(90)));
        }
        c.notes.put("planId", plan);
        c.notes.put("channelCode", channel);
        c.notes.put("batch", batch);
        c.notes.put("labeled", labeled.size());
        c.notes.put("devices", devices.size());
        injector.prepareUsers(concat(batch, normals));
        burst(c, batch, 4, 80);
        natural(c, normals, 1, 3);
        return done(c, batch.get(0), "ACQUISITION_FRAUD",
                "活动 " + ACTIVITY_ID + " 风控告警：有报备的拉新渠道带来一批新账号，开抽时间高度集中（剧本 R3）");
    }

    private InjectService.Injected r4(Ctx c) {
        List<String> risky = c.users("k", 10);
        List<String> normals = c.users("n", 16);
        // 风险账号：两三周前注册、早被中台标过（营销作弊 + 模拟器）
        for (String u : risky) {
            repo.insertRegistration(new Registration(u, c.now.minusDays(c.between(10, 20)), null, null, null, "广州天河区", c.id("dv_" + u + "_"),
                    "Android Emulator", c.segment(36), "VIRTUAL", c.id("addr_" + u + "_"), 0, 0));
            repo.upsert(new Profile("ACCOUNT", u, "MARKETING", c.between(80, 92), List.of("BEHAVIOR.MARKETING_ABUSE", "DEVICE.EMULATOR"),
                    List.of(reason("EMULATOR", "设备环境为模拟器", Map.of(), 35), reason("MARKETING_ABUSE", "多个活动只领奖不消费", Map.of(), 40)),
                    null, null, "MODEL", MODEL_VERSION, c.now.minusDays(9), c.now.plusDays(30)));
        }
        normalRegistrations(c, normals, "广州越秀区");
        // 配置漏洞：权重档位的门槛被误配成"第 3 次抽奖进高价值档"（原来第 10 次才进普通档）
        String original = injector.weightRule();
        String broken = original.replaceFirst("(^|\\s)10:102,103", "$13:104,105");
        if (broken.equals(original)) broken = "3:104,105 " + original;
        String change = injector.setWeightRule(broken);
        injector.prepareUsers(concat(risky, normals));
        // 风险账号每个正好抽 3 次（脚本知道门槛），正常用户抽 1～2 次
        burst(c, risky, 3, 80);
        natural(c, normals, 1, 2);
        c.notes.put("batch", risky);
        c.notes.put("change", change);
        c.notes.put("restore", "下一次注入（或 /agent/v1/inject/reset）时自动改回原值");
        return done(c, risky.get(0), "CONFIG_LOOPHOLE",
                "活动 " + ACTIVITY_ID + " 风控告警：风险账号在高价值奖品上的中奖率明显高于全体（剧本 R4）");
    }

    private InjectService.Injected r5(Ctx c) {
        List<String> users = c.users("u", 20);
        normalRegistrations(c, users, "北京海淀区");
        // 同一个园区网络：只有两个 IP 段
        List<String> segs = List.of(c.segment(59), c.segment(59));
        injector.prepareUsers(users);
        natural(c, users, 1, 3);
        // 中台新策略版本上线，一分钟内把其中 16 个只因共用网络标成中高风险（只有网络类标签）
        List<String> labeled = users.subList(0, 16);
        for (String u : labeled) {
            String seg = segs.get(users.indexOf(u) % 2);
            repo.upsert(new Profile("ACCOUNT", u, "MARKETING", c.between(66, 72), List.of(c.rnd.nextBoolean() ? "NETWORK.PROXY" : "NETWORK.DIAL_UP"),
                    List.of(reason("SHARED_IP", "与大量账号共用 IP 段", Map.of("ipSegment", seg, "peerCount", c.between(200, 800)), 60)),
                    null, null, "MODEL", NET_VERSION, null, c.now.plusHours(24)));
        }
        // 被标之后又抽了一次（正常用户不知道自己被标了）
        natural(c, labeled.subList(0, 8), 1, 1);
        c.notes.put("batch", labeled);
        c.notes.put("strategyVersion", NET_VERSION);
        c.notes.put("labeled", labeled.size());
        return done(c, labeled.get(0), "INCONCLUSIVE",
                "活动 " + ACTIVITY_ID + " 风控告警：一分钟内一批参与过活动的账号被中台标为中高风险（剧本 R5）");
    }

    // ---------- 工具 ----------

    // 正常用户：几天到几个月前自然注册，一人一机、运营商号码、地址各不相同、注册后有使用
    private void normalRegistrations(Ctx c, List<String> users, String region) {
        for (String u : users) {
            repo.insertRegistration(new Registration(u, c.now.minusDays(c.between(3, 90)).minusMinutes(c.between(0, 1440)), null, null, null, region,
                    c.id("dv_" + u + "_"), MODELS.get(c.rnd.nextInt(MODELS.size())), c.segment(c.between(100, 220)), "CARRIER", c.id("addr_" + u + "_"), 0, c.between(3, 7)));
        }
    }

    // 机械地连抽：每个号 n 次，固定间隔
    private void burst(Ctx c, List<String> users, int n, long gapMs) {
        for (String u : users) {
            for (int i = 0; i < n; i++) {
                record(c, u, injector.drawAs(u));
                sleep(gapMs);
            }
        }
    }

    // 正常用户：每人 lo～hi 次，间隔不规则
    private void natural(Ctx c, List<String> users, int lo, int hi) {
        List<String> order = new ArrayList<>(users);
        Collections.shuffle(order, c.rnd);
        for (String u : order) {
            int n = c.between(lo, hi);
            for (int i = 0; i < n; i++) {
                record(c, u, injector.drawAs(u));
                sleep(c.between(100, 400));
            }
        }
    }

    private void record(Ctx c, String user, JsonNode d) {
        c.wins.computeIfAbsent(user, k -> new ArrayList<>()).add(d.path("awardId").asInt());
    }

    private InjectService.Injected done(Ctx c, String target, String verdict, String alert) {
        @SuppressWarnings("unchecked")
        List<String> batch = (List<String>) c.notes.get("batch");
        int draws = 0;
        int high = 0;
        int batchDraws = 0;
        int batchHigh = 0;
        for (Map.Entry<String, List<Integer>> e : c.wins.entrySet()) {
            for (int a : e.getValue()) {
                draws++;
                boolean h = HIGH_VALUE.contains(a);
                if (h) high++;
                if (batch.contains(e.getKey())) {
                    batchDraws++;
                    if (h) batchHigh++;
                }
            }
        }
        c.notes.put("draws", Map.of("total", draws, "highValue", high, "batchDraws", batchDraws, "batchHighValue", batchHigh, "users", c.wins.size()));
        return new InjectService.Injected(c.scenario, target, String.valueOf(ACTIVITY_ID), alert,
                Map.of("verdict", verdict, "keyEvidence", List.of()), Instant.now().toString(), c.notes);
    }

    private static Map<String, Object> reason(String code, String desc, Map<String, Object> evidence, int weight) {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("code", code);
        m.put("desc", desc);
        m.put("evidence", evidence);
        m.put("weight", weight);
        return m;
    }

    private static List<String> concat(List<String> a, List<String> b) {
        List<String> out = new ArrayList<>(a);
        out.addAll(b);
        return out;
    }

    private static void sleep(long ms) {
        try {
            Thread.sleep(ms);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException(e);
        }
    }

    @SuppressWarnings("unused")
    private static Duration ttl(String label) {
        return switch (label.substring(0, label.indexOf('.'))) {
            case "ACCOUNT" -> Duration.ofDays(90);
            case "DEVICE", "GANG" -> Duration.ofDays(30);
            case "BEHAVIOR" -> Duration.ofDays(7);
            case "NETWORK" -> Duration.ofHours(24);
            default -> Duration.ofDays(365);
        };
    }
}
