"""
Cliente da API malha x NOTAM x pista molhada (projeto_malha_lpp).

Uso:
    from malha_client import gerar_relatorio

    pdf = gerar_relatorio("malha.xlsx")                 # bytes do PDF
    gerar_relatorio("malha.xlsx", salvar_em="relatorio.pdf")

Configuração (variáveis de ambiente ou parâmetros da função):
    MALHA_API_URL  padrão: http://ec2-3-137-219-87.us-east-2.compute.amazonaws.com/malha
    MALHA_API_KEY  obrigatória: a API_KEY do .env do EC2 (vai no cabeçalho X-API-Key)

Log: usa o logger "malha_client" (logging padrão do Python). A cada relatório registra quantas
requests a API fez à Tomorrow.io e o consumo da cota (2000/hora, 10000/dia). Para ver no console:
    logging.basicConfig(level=logging.INFO)

Dependência: requests (pip install requests).
"""

from __future__ import annotations

import logging
import os
import time
from pathlib import Path
from typing import BinaryIO, Optional, Sequence, Union

import requests

log = logging.getLogger("malha_client")

TOMORROW_LIMITE_HORA = 2000
TOMORROW_LIMITE_DIA = 10000

URL_PADRAO = "http://ec2-3-137-219-87.us-east-2.compute.amazonaws.com/malha"

# a análise de um mês leva minutos: (conexão, resposta) em segundos
TIMEOUT_HEALTH = (10, 20)
TIMEOUT_RELATORIO = (10, 900)

Malha = Union[str, Path, bytes, BinaryIO]

# o PDF sai só com estes aeroportos (ICAO ou IATA); None/vazio = todos
AEROPORTOS_PADRAO = ("SBSV", "SBBE")


class MalhaApiError(Exception):
    """Falha ao falar com a API (fora do ar, chave errada, malha inválida...)."""

    def __init__(self, mensagem: str, status: Optional[int] = None):
        super().__init__(mensagem)
        self.status = status


def _config(url: Optional[str], api_key: Optional[str]) -> tuple[str, str]:
    url = (url or os.getenv("MALHA_API_URL") or URL_PADRAO).rstrip("/")
    api_key = api_key or os.getenv("MALHA_API_KEY")
    if not api_key:
        raise MalhaApiError("Defina MALHA_API_KEY (ou passe api_key=...)")
    return url, api_key


def _mensagem(resp: requests.Response) -> str:
    try:
        corpo = resp.json()
        msg = corpo.get("message") or corpo.get("checks") or corpo
        return msg if isinstance(msg, str) else str(msg)
    except ValueError:
        return resp.text[:300] or resp.reason


def checar_api(url: Optional[str] = None) -> dict:
    """GET /health. Devolve o JSON se a API estiver pronta (200); senão levanta MalhaApiError."""
    url = (url or os.getenv("MALHA_API_URL") or URL_PADRAO).rstrip("/")
    try:
        resp = requests.get(f"{url}/health", timeout=TIMEOUT_HEALTH)
    except requests.RequestException as e:
        raise MalhaApiError(f"API sem resposta em {url}: {e}") from e
    if resp.status_code != 200:
        log.error("API não está pronta (HTTP %s): %s", resp.status_code, _mensagem(resp))
        raise MalhaApiError(f"API não está pronta (HTTP {resp.status_code}): {_mensagem(resp)}", resp.status_code)
    corpo = resp.json()
    uso = corpo.get("tomorrow_requests") or {}
    log.info(
        "API pronta | Tomorrow.io: %s na última hora, %s nas últimas 24 h",
        uso.get("ultima_hora", "?"),
        uso.get("ultimas_24h", "?"),
    )
    return corpo


def _ler_malha(malha: Malha, nome: Optional[str]) -> tuple[str, bytes]:
    if isinstance(malha, (str, Path)):
        caminho = Path(malha)
        if not caminho.is_file():
            raise MalhaApiError(f"Arquivo não encontrado: {caminho}")
        return nome or caminho.name, caminho.read_bytes()
    if isinstance(malha, (bytes, bytearray)):
        return nome or "malha.xlsx", bytes(malha)
    # arquivo aberto (open(..., "rb"), upload de framework web etc.)
    dados = malha.read()
    return nome or Path(getattr(malha, "name", "malha.xlsx")).name, dados


def gerar_relatorio(
    malha: Malha,
    salvar_em: Optional[Union[str, Path]] = None,
    *,
    nome_arquivo: Optional[str] = None,
    url: Optional[str] = None,
    api_key: Optional[str] = None,
    checar_antes: bool = True,
    aeroportos: Optional[Sequence[str]] = AEROPORTOS_PADRAO,
) -> bytes:
    """
    Envia a malha (.xlsx ou .csv) e devolve o PDF do relatório (bytes).

    malha:        caminho do arquivo, bytes ou arquivo aberto em modo binário
    salvar_em:    se informado, grava o PDF neste caminho também
    nome_arquivo: nome enviado à API (padrão: nome do arquivo; importa a extensão .xlsx/.csv)
    checar_antes: faz o GET /health antes e não envia a malha se a API não estiver pronta
    aeroportos:   só estes aeroportos no PDF (padrão SBSV e SBBE); None ou vazio = todos

    O período é decidido pela API: de hoje + 7 dias até o fim da malha.
    Levanta MalhaApiError em qualquer falha.
    """
    url, api_key = _config(url, api_key)
    if checar_antes:
        checar_api(url)

    nome, dados = _ler_malha(malha, nome_arquivo)
    log.info("enviando %s (%.0f KB) para %s", nome, len(dados) / 1024, url)
    inicio = time.monotonic()
    tipo = "text/csv" if nome.lower().endswith(".csv") else "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    try:
        resp = requests.post(
            f"{url}/api/malha/relatorio",
            headers={"X-API-Key": api_key},
            files={"file": (nome, dados, tipo)},
            params={"airport": ",".join(aeroportos)} if aeroportos else None,
            timeout=TIMEOUT_RELATORIO,
        )
    except requests.Timeout as e:
        raise MalhaApiError("A API demorou mais de 15 min para gerar o relatório") from e
    except requests.RequestException as e:
        raise MalhaApiError(f"Falha ao enviar a malha: {e}") from e

    if resp.status_code != 200:
        log.error("API respondeu HTTP %s: %s", resp.status_code, _mensagem(resp))
    if resp.status_code == 401:
        raise MalhaApiError("Chave recusada pela API (confira MALHA_API_KEY)", 401)
    if resp.status_code != 200:
        raise MalhaApiError(f"Erro ao gerar o relatório (HTTP {resp.status_code}): {_mensagem(resp)}", resp.status_code)
    if not resp.content.startswith(b"%PDF"):
        raise MalhaApiError("A API respondeu 200, mas o conteúdo não é um PDF")

    _log_tomorrow(resp, time.monotonic() - inicio, len(resp.content))
    if salvar_em:
        Path(salvar_em).write_bytes(resp.content)
        log.info("PDF salvo em %s", salvar_em)
    return resp.content


def _log_tomorrow(resp: requests.Response, segundos: float, tamanho: int) -> None:
    """Registra o consumo da Tomorrow.io que a API manda nos cabeçalhos X-Tomorrow-*."""
    h = resp.headers

    def num(nome: str) -> Optional[int]:
        try:
            return int(h[nome])
        except (KeyError, ValueError):
            return None

    req, cache, erros = num("X-Tomorrow-Requests"), num("X-Tomorrow-Cache-Hits"), num("X-Tomorrow-Errors")
    hora, dia = num("X-Tomorrow-Last-Hour"), num("X-Tomorrow-Last-24h")
    log.info("relatório gerado em %.0f s (%.0f KB)", segundos, tamanho / 1024)
    if req is None:
        log.warning("a API não informou o consumo da Tomorrow.io (versão antiga da API?)")
        return
    log.info(
        "Tomorrow.io: %d requests neste relatório (%s do cache, %s erros) | última hora %s/%d | 24 h %s/%d",
        req, cache, erros, hora, TOMORROW_LIMITE_HORA, dia, TOMORROW_LIMITE_DIA,
    )
    if (hora or 0) >= 0.8 * TOMORROW_LIMITE_HORA or (dia or 0) >= 0.8 * TOMORROW_LIMITE_DIA:
        log.warning("Tomorrow.io acima de 80%% da cota (hora %s/%d, dia %s/%d)", hora, TOMORROW_LIMITE_HORA, dia, TOMORROW_LIMITE_DIA)
    if erros:
        log.warning("Tomorrow.io teve %s erros: parte do relatório pode estar sem probabilidade de chuva", erros)


if __name__ == "__main__":
    # teste rápido: MALHA_API_KEY=... python malha_client.py malha.xlsx relatorio.pdf
    import sys

    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    if len(sys.argv) < 2:
        sys.exit("uso: python malha_client.py <malha.xlsx> [saida.pdf]")
    saida = sys.argv[2] if len(sys.argv) > 2 else "relatorio.pdf"
    gerar_relatorio(sys.argv[1], salvar_em=saida)
