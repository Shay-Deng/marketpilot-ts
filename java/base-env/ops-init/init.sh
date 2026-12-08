#!/bin/sh
# 一次性任务：给已经初始化过的 MySQL 补建 xxl-job 和 Nacos 的库（建表脚本来自底座仓库 docs/dev-ops/mysql/sql，原样执行）
# MySQL 的 initdb 脚本只在数据卷第一次初始化时跑，线上和本机的数据卷早就存在，所以单独用这个任务补；
# 已经建好的库直接跳过，重复执行没有副作用。口令走环境变量 MYSQL_PWD，不出现在命令行里
set -eu
has_table() {
  n=$(mysql -h mysql -uroot -N -e "select count(*) from information_schema.tables where table_schema='$1' and table_name='$2'")
  [ "$n" -gt 0 ]
}
apply() {
  db=$1; table=$2; file=$3
  if has_table "$db" "$table"; then
    echo "$db 已存在，跳过"
  else
    echo "建库 $db（$file）"
    mysql -h mysql -uroot < "/sql/$file"
  fi
}
apply xxl_job xxl_job_info xxl_job.sql
apply nacos_config config_info nacos.sql
