import { FormExtensionAbility, formBindingData, formInfo } from '@kit.FormKit';
import { Want } from '@kit.AbilityKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import {
  addForm,
  buildCardData,
  CARD_4X2_A,
  refreshAllForms,
  refreshForm,
  removeForm,
  stepFormFeed
} from '../common/BoardService';

const TAG: string = 'NextBotForm';
const DOMAIN: number = 0x0000;

/**
 * 服务卡片扩展：2×2 A/C 与 2×4 A/B/C 共用这一个 FormExtensionAbility。
 *  - onAddForm：立刻回一份空态（放大头像）帧，同时登记 formId → 拉最新看板 → updateForm 真数据；
 *  - onUpdateForm：系统定时刷新 / formProvider.setFormNextRefreshTime 到点触发（只刷该实例，并推进一页轮播）；
 *  - onFormEvent：卡片内 postCardAction(message) 触发：
 *      · feedNext → 该卡片轮播推进一页并立即刷新；
 *      · refresh  → 立即拉最新看板 + 头像并刷新全部卡片；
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
    const cardName: string = formName.length > 0 ? formName : CARD_4X2_A;
    const data: Record<string, string> = buildCardData(null, cardName, Date.now(), 0);
    const binding: formBindingData.FormBindingData = formBindingData.createFormBindingData(data);
    if (formId.length > 0) {
      this.registerAndRefresh(formId, cardName);
    }
    return binding;
  }

  private async registerAndRefresh(formId: string, formName: string): Promise<void> {
    await addForm(this.context, formId, formName);
    await refreshAllForms(this.context, false, false);
  }

  onUpdateForm(formId: string): void {
    // 系统定时刷新：拉最新看板 + 只刷新这一个实例，并把信息流推进一页（卡片不能自己逐秒轮播）
    refreshForm(this.context, formId, true).catch((e: Error) => {
      hilog.warn(DOMAIN, TAG, 'refreshForm failed: %{public}s', e.message);
    });
  }

  onFormEvent(formId: string, message: string): void {
    if (message.indexOf('feedNext') >= 0) {
      stepFormFeed(this.context, formId).catch((e: Error) => {
        hilog.warn(DOMAIN, TAG, 'stepFormFeed failed: %{public}s', e.message);
      });
      return;
    }
    if (message.indexOf('refresh') >= 0) {
      refreshAllForms(this.context, true, false).catch((e: Error) => {
        hilog.warn(DOMAIN, TAG, 'refreshAllForms failed: %{public}s', e.message);
      });
    }
  }

  private async unregister(formId: string): Promise<void> {
    await removeForm(this.context, formId);
  }

  onRemoveForm(formId: string): void {
    this.unregister(formId);
  }
}
