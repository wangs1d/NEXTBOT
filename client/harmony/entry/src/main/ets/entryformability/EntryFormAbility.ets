import { FormExtensionAbility, formBindingData, formInfo } from '@kit.FormKit';
import { Want } from '@kit.AbilityKit';
import { addForm, buildCardData, refreshAllForms, removeForm } from '../common/BoardService';

/**
 * 服务卡片扩展：2×2 与 4×2 共用这一个 FormExtensionAbility。
 *  - onAddForm：立刻回一份占位（空态）帧，同时登记 formId → 拉最新看板 → updateForm 真数据；
 *  - onUpdateForm：系统定时刷新 / formProvider.setFormNextRefreshTime 到点触发；
 *  - onFormEvent：卡片内 postCardAction(message) 触发立即刷新；
 *  - onRemoveForm：从登记表里摘掉。
 */
export default class EntryFormAbility extends FormExtensionAbility {
  onAddForm(want: Want): formBindingData.FormBindingData {
    let formId: string = '';
    let formName: string = '';
    const params: Record<string, Object> | undefined = want.parameters;
    if (params !== undefined) {
      const idVal: Object | undefined = params[formInfo.FormParam.IDENTITY_KEY];
      if (idVal !== undefined) {
        formId = idVal.toString();
      }
      const nameVal: Object | undefined = params[formInfo.FormParam.NAME_KEY];
      if (nameVal !== undefined) {
        formName = nameVal.toString();
      }
    }
    const data: Record<string, string> = buildCardData(null, formName === 'widget_2x2', Date.now());
    const binding: formBindingData.FormBindingData = formBindingData.createFormBindingData(data);
    if (formId.length > 0) {
      this.registerAndRefresh(formId, formName);
    }
    return binding;
  }

  private async registerAndRefresh(formId: string, formName: string): Promise<void> {
    await addForm(this.context, formId, formName);
    await refreshAllForms(this.context);
  }

  private async refreshAll(): Promise<void> {
    await refreshAllForms(this.context);
  }

  onUpdateForm(formId: string): void {
    this.refreshAll();
  }

  onFormEvent(formId: string, message: string): void {
    if (message === 'refresh') {
      this.refreshAll();
    }
  }

  private async unregister(formId: string): Promise<void> {
    await removeForm(this.context, formId);
  }

  onRemoveForm(formId: string): void {
    this.unregister(formId);
  }
}