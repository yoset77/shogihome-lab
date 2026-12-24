# Server File Upload

この文書は、Browserから`KIFU_DIR`へ棋譜、定跡、SFEN fileを追加する機能の設計意図と判断基準を記録します。対応拡張子と容量上限の現行値はcodeと設定を正本とします。

## Intent

同期folderを`KIFU_DIR`に指定していないdeviceからも、serverが管理する棋譜や定跡を追加できるようにします。Uploadはfileの追加であり、現在の棋譜へ取り込む操作やBook sessionを開く操作とは分けます。選択したfileのbyte列をそのまま保存し、uploadを理由に内容を書き換えません。

保存名の変更と、管理画面での保存先folder選択・作成を提供し、local fileの改名やserver側の手動操作なしに同名競合の回避と分類を行えるようにします。Uploadは [Server File Management](server-file-management.md) の画面から開始し、現在表示しているフォルダを保存先として表示します。既存server fileのrenameや削除はUploadの操作に含めず、同じ画面でも独立した管理APIで扱います。

## Explicit Destination and Overwrite

新しい保存は既存fileの保護を優先し、同名競合を上書きの暗黙の承認とみなしません。上書き確認は実際の保存先を対象とし、承認後に保存名や保存先を取り直して別のfileを置き換えることを避けます。

共有する保存policyでも、競合確認だけのために定跡の全件exportや解析結果生成を行いません。確認のキャンセルはエラーではなく、既存fileと未保存内容を保持する正常な中断です。

## Independent Batch Results

複数fileの追加は全件一括のtransactionにはしません。成功済みfileは残し、競合や失敗をfile単位で扱います。別fileの失敗を理由に成功済みの追加を削除せず、再試行も未完了の対象だけに限定します。

Folder作成も独立した明示操作であり、uploadのキャンセルをfolder削除の指示にはしません。入力や作成に失敗しても選択fileと編集内容を維持し、userが修正して再試行できることを優先します。

責務、path検証、streamingとatomic publicationの保証は [Storage Architecture](../architecture/storage.md) を参照してください。
