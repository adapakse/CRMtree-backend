### Dostęp do bazy Azure Postgres z lokalnego komputera
Serwer ma firewall — trzeba dodać regułę dla swojego IP, potem posprzątać:
```bash
MYIP=$(curl -s https://api.ipify.org)
az postgres flexible-server firewall-rule create --name crmtree-db --resource-group rg-crmtree-prod --rule-name <twoja-nazwa> --start-ip-address "$MYIP" --end-ip-address "$MYIP"
# ... praca ...
az postgres flexible-server firewall-rule delete --name crmtree-db --resource-group rg-crmtree-prod --rule-name <twoja-nazwa> --yes
```
Connection string: `host=crmtree-db.postgres.database.azure.com port=5432 dbname=<crmtreedb|crmtreedb_int> user=crmtreeadmin sslmode=require` (hasło: sekret `db-password` w Key Vault).
