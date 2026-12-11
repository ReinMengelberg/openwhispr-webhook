// OpenWhispr Call Lookup: prints the calls in a short time window from the macOS call
// history, as JSON. It exists so that Full Disk Access can go to this one small program
// instead of to node. It opens one file, read-only, and does nothing else.
//   call-lookup               {"calls": <number of calls>}   (is it readable?)
//   call-lookup <from> <to>   [{...}, ...]   seconds since 2001-01-01, at most 48 hours apart
#include <sqlite3.h>
#include <stdio.h>
#include <stdlib.h>

static int fail(const char *why) {
  printf("{\"error\":\"%s\"}\n", why);
  return 1;
}

int main(int argc, char **argv) {
  const char *home = getenv("HOME");
  char uri[2048];
  if (!home || snprintf(uri, sizeof uri, "file:%s/Library/Application Support/CallHistoryDB/CallHistory.storedata?mode=ro", home) >= (int)sizeof uri) return fail("no home folder");

  const char *sql = "SELECT json_object('calls', count(*)) FROM ZCALLRECORD";
  double from = 0, to = 0;
  if (argc == 3) {
    from = atof(argv[1]);
    to = atof(argv[2]);
    if (!(to >= from && to - from <= 48 * 3600)) return fail("window must be 0 to 48 hours");
    sql = "SELECT json_group_array(json_object('ZDATE', ZDATE, 'ZDURATION', ZDURATION, 'ZORIGINATED', ZORIGINATED,"
          " 'ZISO_COUNTRY_CODE', ZISO_COUNTRY_CODE, '_address', CAST(ZADDRESS AS TEXT)))"
          " FROM ZCALLRECORD WHERE ZDATE BETWEEN ?1 AND ?2 AND ZDURATION > 0";
  } else if (argc != 1) return fail("usage: call-lookup [from to]");

  sqlite3 *db = NULL;
  sqlite3_stmt *st = NULL;
  int rc = sqlite3_open_v2(uri, &db, SQLITE_OPEN_READONLY | SQLITE_OPEN_URI, NULL);
  if (rc == SQLITE_OK) rc = sqlite3_busy_timeout(db, 3000);
  if (rc == SQLITE_OK) rc = sqlite3_prepare_v2(db, sql, -1, &st, NULL);
  if (rc == SQLITE_AUTH || rc == SQLITE_CANTOPEN || rc == SQLITE_PERM) return fail("no Full Disk Access");
  if (rc != SQLITE_OK) return fail("call history has an unexpected format");
  if (argc == 3) { sqlite3_bind_double(st, 1, from); sqlite3_bind_double(st, 2, to); }
  if (sqlite3_step(st) != SQLITE_ROW) return fail("call history could not be read");
  printf("%s\n", (const char *)sqlite3_column_text(st, 0));
  sqlite3_finalize(st);
  sqlite3_close(db);
  return 0;
}
