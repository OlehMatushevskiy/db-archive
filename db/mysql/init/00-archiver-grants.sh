# MySQL schemas are databases, so the archiver package needs its own two
# databases; the application user gets full rights there (including EVENT),
# but nothing server-wide. One read-only table from performance_schema is
# granted too: Cold Score reads the per-table read counter from it.
# The mysql client is called directly: the image's docker_process_sql helper
# is not available to this script, so using it made the whole init fail.
mysql -uroot -p"${MYSQL_ROOT_PASSWORD}" <<-EOSQL
    CREATE DATABASE IF NOT EXISTS dbarchive;
    CREATE DATABASE IF NOT EXISTS archive;
    GRANT ALL PRIVILEGES ON dbarchive.* TO '${MYSQL_USER}'@'%';
    GRANT ALL PRIVILEGES ON archive.* TO '${MYSQL_USER}'@'%';
    GRANT SELECT ON performance_schema.table_io_waits_summary_by_table TO '${MYSQL_USER}'@'%';
EOSQL
