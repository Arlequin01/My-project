"""台帳CSVのスキーマを最新定義に更新する。

既存データを保持したまま、不足している列を追加・改名する。
実行前に 90_資料/backup/ へ自動バックアップを取る。

使い方: 同フォルダの スキーマ更新.bat をダブルクリック
"""

import csv
import shutil
import sys
from datetime import datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
LEDGER = ROOT / "00_台帳"
BACKUP = ROOT / "90_資料" / "backup"

# 各台帳の最終的な列順。既存列はそのまま、無い列を所定の位置に挿入する。
SCHEMA = {
    "物件マスタ": [
        "物件ID", "物件名", "住所", "種別", "戸数", "管理形態",
        "発注者区分", "発注者名", "先方担当者", "連絡先",
        "自社担当ID", "会計得意先コード", "特定建築物", "稼働状況", "備考",
    ],
    "契約マスタ": [
        "契約ID", "物件ID", "業務種別", "契約金額_月額", "税区分", "請求サイクル",
        "契約開始日", "契約終了日", "更新月", "自動更新",
        "想定原価_月額", "想定粗利率", "最終改定日", "前回改定率", "稼働状況", "備考",
    ],
    "業者マスタ": [
        "業者ID", "業者名", "業種", "担当者", "電話", "メール",
        "支払サイト", "会計仕入先コード", "備考",
    ],
    "スタッフマスタ": [
        "スタッフID", "氏名", "所属", "雇用区分",
        "単価区分", "単価", "勤務パターン", "稼働状況", "備考",
    ],
    "作業予定台帳": [
        "案件ID", "物件ID", "業者ID", "作業種別", "法定区分", "点検ID",
        "予定日", "実施日", "報告書受領",
        "見積金額", "業者請求額", "請求先", "税区分",
        "請求日", "請求金額", "請求書番号", "会計伝票番号", "入金日",
        "ステータス", "起票元PDF", "備考",
    ],
    "法定点検マスタ": [
        "点検ID", "物件ID", "点検種別", "根拠法令", "頻度_月",
        "前回実施日", "次回期限",
        "報告要否", "報告先", "報告頻度_月", "前回報告日", "次回報告期限",
        "担当業者ID", "稼働状況", "備考",
    ],
    "原価台帳": [
        "原価ID", "年月", "物件ID", "費目", "金額", "税区分",
        "摘要", "関連案件ID", "スタッフID",
    ],
}

# 旧列名 -> 新列名。データを保ったまま見出しだけ差し替える。
RENAME = {
    "物件マスタ": {"担当者": "先方担当者"},
}


def read_csv(path: Path):
    with path.open(encoding="utf-8-sig", newline="") as f:
        rows = list(csv.reader(f))
    if not rows:
        return [], []
    return rows[0], rows[1:]


def write_csv(path: Path, header, rows):
    with path.open("w", encoding="utf-8-sig", newline="") as f:
        w = csv.writer(f, lineterminator="\r\n")
        w.writerow(header)
        w.writerows(rows)


def migrate(name: str, columns: list[str]) -> str:
    path = LEDGER / f"{name}.csv"
    if not path.exists():
        write_csv(path, columns, [])
        return f"新規作成 ({len(columns)}列)"

    old_header, rows = read_csv(path)
    if not old_header:
        write_csv(path, columns, [])
        return f"空だったため見出しを作成 ({len(columns)}列)"

    # 改名を適用
    renamed = []
    for col in old_header:
        new = RENAME.get(name, {}).get(col)
        renamed.append(new if new and new not in old_header else col)

    if renamed == columns:
        return "変更なし"

    # 旧データを列名で引けるようにする
    index = {col: i for i, col in enumerate(renamed)}
    new_rows = []
    for row in rows:
        row = row + [""] * (len(renamed) - len(row))
        new_rows.append([row[index[c]] if c in index else "" for c in columns])

    added = [c for c in columns if c not in renamed]
    dropped = [c for c in renamed if c not in columns]

    write_csv(path, columns, new_rows)

    parts = []
    if added:
        parts.append(f"追加 {len(added)}列: {', '.join(added)}")
    if dropped:
        parts.append(f"⚠ 定義外の列を削除: {', '.join(dropped)}")
    parts.append(f"{len(new_rows)}行を保持")
    return " / ".join(parts)


def main() -> int:
    if not LEDGER.exists():
        print(f"エラー: 台帳フォルダが見つかりません -> {LEDGER}")
        return 1

    stamp = datetime.now().strftime("%Y-%m-%d_%H%M")
    dest = BACKUP / stamp
    dest.mkdir(parents=True, exist_ok=True)
    for f in LEDGER.glob("*.csv"):
        shutil.copy2(f, dest / f.name)
    print(f"バックアップ: 90_資料/backup/{stamp}/\n")

    for name, columns in SCHEMA.items():
        try:
            print(f"  {name:8} : {migrate(name, columns)}")
        except PermissionError:
            print(f"  {name:8} : ✗ 書き込めません。Excelで開いていないか確認してください")
            return 1

    print("\n完了。列の意味は 00_台帳/_スキーマ.md を参照してください。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
