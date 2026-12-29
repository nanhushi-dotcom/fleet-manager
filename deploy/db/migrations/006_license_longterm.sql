-- 006: 驾驶证到期日允许为空 = 「长期」有效
--
-- 背景：部分驾驶证换证后核发标注「长期」，没有具体到期日，原来的 NOT NULL 存不进去。
-- 语义：license_expiry 为 NULL 即「长期」——
--   · 列表 / 导出显示「长期」，派生状态恒为「有效」
--   · 仪表盘与每日提醒自动跳过：`license_expiry <= CURRENT_DATE + 30` 对 NULL
--     结果为 NULL 不命中，daily-alert.sh 一行都不用改
-- 顺序：先执行本迁移再发前端 —— 放宽约束不破坏任何旧行为（旧前端仍在前端层必填）；
--   反过来先发前端，新前端提交的 NULL 会被旧约束拒掉，出现一段「选了长期存不上」的窗口。

ALTER TABLE public.drivers ALTER COLUMN license_expiry DROP NOT NULL;

COMMENT ON COLUMN public.drivers.license_expiry IS
  '驾驶证到期日；NULL = 长期有效，不参与到期提醒';

-- 放宽列约束同样是 DDL：按惯例通知 PostgREST 重载 schema（宁可多发一次）
NOTIFY pgrst, 'reload schema';
