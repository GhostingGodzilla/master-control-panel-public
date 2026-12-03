# Websites

Apache and MySQL from [XAMPP](https://www.apachefriends.org/), found automatically on any drive. Set the XAMPP folder in **Settings → Add-ons → Websites** if yours has another name.

**Sites** checks every local site address every 5 minutes (response time, 24-hour uptime, ups and downs). **Backups** dumps every MySQL database with `mysqldump` into compressed files (MySQL must be running; the password, if any, is passed only through the process environment), and **Database sizes** records each database's size once a day while MySQL runs (400 days kept), with its change over 7 and 30 days and the fastest grower. **PHP errors** groups repeated PHP errors from the Apache and PHP logs.

If your MySQL root user has a password, put it in the Windows user environment variable `MCP_MYSQL_PASSWORD`. Backups go to `.mcp-data\mysql-backups\<date>\<database>.sql.gz`.
