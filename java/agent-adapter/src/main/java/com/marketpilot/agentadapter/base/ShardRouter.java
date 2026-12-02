package com.marketpilot.agentadapter.base;

// 与底座 db-router（DBRouterStrategyHashCode）相同的路由算法：
// idx = (库数 × 表数 − 1) & (hash ^ (hash >>> 16))；库号 = idx / 表数 + 1；表号 = idx − 表数 × (库号 − 1)
// 只读查询其实可以扫全部分片，但注入器写数据、按用户精确查都要落在底座会读的那张表上，所以必须一致
public final class ShardRouter {
    private final int dbCount;
    private final int tbCount;

    public ShardRouter(int dbCount, int tbCount) {
        this.dbCount = dbCount;
        this.tbCount = tbCount;
    }

    public record Shard(int db, int tb) {
        // 库名后缀：01、02
        public String dbSuffix() {
            return String.format("%02d", db);
        }

        // 表名后缀：000…003
        public String tbSuffix() {
            return String.format("%03d", tb);
        }
    }

    public Shard route(String userId) {
        int size = dbCount * tbCount;
        int h = userId.hashCode();
        int idx = (size - 1) & (h ^ (h >>> 16));
        int db = idx / tbCount + 1;
        int tb = idx - tbCount * (db - 1);
        return new Shard(db, tb);
    }

    public int dbCount() {
        return dbCount;
    }

    public int tbCount() {
        return tbCount;
    }
}
