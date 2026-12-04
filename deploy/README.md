# Deploy no EC2 (AWS)

Mesmo esquema do `fortran` e do `notam_schedule`:

- push na `master` → GitHub Actions (`.github/workflows/deploy.yml`) roda typecheck, testes e build da imagem →
  entra no EC2 por SSH → `deploy/atualizar.sh` (git reset + `docker compose up --build`);
- o container `malha-lpp` fica na rede `fortran_default`, junto com o Caddy e o `notam-schedule`;
- o Caddy do `~/fortran` publica a API em `/malha/` (rota em `fortran/deploy/Caddyfile`).

URL: `http://ec2-3-137-219-87.us-east-2.compute.amazonaws.com/malha/`

## Primeira instalação

### 1. Repositório no GitHub

Crie o repositório (ex.: `projeto_malha_lpp`) e faça o primeiro push da `master`.
`malha.xlsx`, `.env` e `data/cache` estão no `.gitignore` e não sobem.

### 2. Clone e `.env` no EC2

```bash
cd ~ && git clone git@github.com:<org>/projeto_malha_lpp.git
```

`~/projeto_malha_lpp/.env`:

```
# chave que quem chama esta API manda no cabeçalho X-API-Key (a API fica pública pelo Caddy)
# gere com: openssl rand -hex 24
API_KEY=
# a mesma NOTAM_API_KEY do ~/notam_schedule/.env (o notam-schedule exige no EC2)
NOTAM_API_KEY=
TOMORROW_API_KEY=
```

O `NOTAM_API_URL` não vai no `.env`: o `docker-compose.yml` já aponta para `http://notam-schedule:8000`.

### 3. Chave SSH de deploy

No EC2, uma chave só para este deploy:

```bash
ssh-keygen -t ed25519 -N '' -f ~/.ssh/deploy_malha_lpp -C deploy-malha-lpp
# libera a chave só para rodar o atualizar.sh:
echo "command=\"bash ~/projeto_malha_lpp/deploy/atualizar.sh\",no-port-forwarding,no-pty $(cat ~/.ssh/deploy_malha_lpp.pub)" >> ~/.ssh/authorized_keys
cat ~/.ssh/deploy_malha_lpp      # vai no secret EC2_SSH_KEY
```

Na sua máquina: `ssh-keyscan -H ec2-3-137-219-87.us-east-2.compute.amazonaws.com` → secret `EC2_KNOWN_HOSTS`.

### 4. Secrets do GitHub

Settings > Secrets and variables > Actions (os mesmos nomes do `fortran`):

| Secret | Valor |
|---|---|
| `EC2_HOST` | `ec2-3-137-219-87.us-east-2.compute.amazonaws.com` |
| `EC2_USER` | usuário do EC2 (ex.: `ubuntu`) |
| `EC2_SSH_KEY` | chave privada do passo 3 |
| `EC2_KNOWN_HOSTS` | saída do `ssh-keyscan` |

### 5. Rota no Caddy

A rota `/malha/` já está em `fortran/deploy/Caddyfile`. Faça o push do `fortran`: o `atualizar.sh`
dele reinicia o Caddy quando o Caddyfile muda.

### 6. Primeiro deploy

Push na `master` deste repositório (ou Actions > Deploy no EC2 > Run workflow).
Na mão, no EC2: `bash ~/projeto_malha_lpp/deploy/atualizar.sh`.

## Usar

```bash
URL=http://ec2-3-137-219-87.us-east-2.compute.amazonaws.com/malha

# checagem antes de mandar a malha: 200 = ok; 503 = notam-schedule fora (o corpo diz o motivo)
curl -i $URL/health

# relatório PDF (de hoje + 7 dias até o fim da malha)
curl -X POST "$URL/api/malha/relatorio" -H "X-API-Key: <API_KEY>" \
  -F "file=@malha.xlsx" -o relatorio.pdf
```

Dentro do EC2, sem passar pelo Caddy: `curl http://127.0.0.1:8003/health`.
