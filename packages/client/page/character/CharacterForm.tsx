import {
  Box,
  Grid,
  Typography,
  TextField,
  FormControl,
  InputLabel,
  Select,
  MenuItem,
  FormHelperText,
  Alert,
  Chip,
  Stack,
  Avatar,
  Accordion,
  AccordionSummary,
  AccordionDetails,
} from '@mui/material';
import { FC, useState, useRef, ChangeEvent, useEffect } from 'react';

import { useForm, Controller } from 'react-hook-form';
import CloudUpload from '@mui/icons-material/CloudUpload';
import AutoStoriesOutlinedIcon from '@mui/icons-material/AutoStoriesOutlined';
import { useCharacterApi, useLoreApi, useTermApi } from '../../hook/api/index.js';
import { GlassButton, GlassCard, GlassPaper, GlassSelect } from '../../layout/component/glass/index.js';
import { useToast } from '../../provider/ToastProvider.jsx';
import { containerSpacing } from '../../style/index.js';
import {
  getEmotionSelectLabel,
  getLangAlertText,
  getLangText,
  formatLang,
  emotionToLangKey,
  getGenderSelectLabel,
} from '../../util/translateUtils.js';
import { Swiper, SwiperClass, SwiperSlide } from 'swiper/react';
import { A11y, EffectFade, Mousewheel, Pagination } from 'swiper/modules';
import { ImageCropModal, RomanticTitle, SolidMetallicButton, PortraitWithChip } from '../../layout/component/index.js';
import {
  EmotionValue,
  DEFAULT_EMOTION,
  LANG_KEYS,
  LIMIT_5MB,
  REQUEST_CHARACTER_LIMIT,
  SUPPORTED_IMAGE_MIMETYPES,
  getImageInputAccept,
  PortraitUrlMap,
} from '@rita-berenice/shared/config';
import { UploadedCharacterImage, CharacterInfo, CharacterCdo } from '@rita-berenice/shared/domain';
import { isCharacterInfo, createBasicCharacterInfo } from '@rita-berenice/shared/util';
import { cleanupBlobUrl, processCroppedImage } from '../../util/cropImageUtils.js';
import { apiClient, genApiUrl, getClientErrorMessage } from '../../util/clientApiHelpers.js';
import { characterEditPayload, isEditorConflict, reconcileCharacter } from './editorVersion.js';
import { useLanguage } from '../../provider/LanguageProvider.js';
import { runRetriableQueue } from '../../util/retriableQueue.js';
import { getCharacterCropAspect, getCharacterCropOutputSize } from './characterImageCrop.js';
import { getStoredCharacterImageRows } from './storedCharacterImageRows.js';
import { LoreManagerDialog } from '../lore/LoreManagerDialog.js';
import ExpandMoreIcon from '@mui/icons-material/ExpandMore';

// 🎨 Constants
const AUTO_SLIDE_DELAY = 100;
const TOAST_DURATION = 1500;
const EMPTY_IMAGE_HEIGHT = 300;
const IMAGE_UPLOAD_CONCURRENCY = 2;
const IMAGE_UPLOAD_MAX_ATTEMPTS = 3;
const IMAGE_UPLOAD_RETRY_DELAY_MS = 750;

// 🎨 Helper Functions
const getVisibleImages = (images: UploadedCharacterImage[]) => images.filter((img) => !img?.toDelete);

const getEmotionLabel = (emotionKey: string) =>
  getEmotionSelectLabel().find((e) => e.key === emotionKey)?.label || emotionKey;

type Props = {
  mode: 'create' | 'edit';
  userId: string;
  characterInfo?: CharacterInfo;
  portraitUrls?: PortraitUrlMap;
  avatarUrls?: PortraitUrlMap;
  onCancel: () => void;
  onSuccess: (characterId: string) => void;
};

export const CharacterForm: FC<Props> = ({
  mode,
  userId,
  characterInfo,
  portraitUrls,
  avatarUrls,
  onCancel,
  onSuccess,
}) => {
  const { addToast } = useToast();
  const { lang } = useLanguage();
  const [conflict, setConflict] = useState(false);
  const [latest, setLatest] = useState<CharacterInfo>();
  const savedVersionRef = useRef<string>(undefined);
  const reconciledCharacterRef = useRef<CharacterInfo>(undefined);
  const originalCharacterRef = useRef<CharacterInfo>(undefined);
  const initialIdRef = useRef<string>(undefined);
  const imagesIdRef = useRef<string>(undefined);
  const identityGenerationRef = useRef(0);
  const { storeCharacter, uploadCharacterImage, createCharacterFolder, deleteCharacterImage, refreshCharacterImages } =
    useCharacterApi();
  const { storeLore } = useLoreApi();
  const termApi = useTermApi();
  const characterTermsQuery = termApi.getTermsByCharacterId(characterInfo?.characterId ?? '');
  const [termDraft, setTermDraft] = useState({ koreanTerm: '', englishTerm: '' });
  const [termEdits, setTermEdits] = useState<Record<string, { koreanTerm: string; englishTerm: string }>>({});
  const [addingCharacterTerm, setAddingCharacterTerm] = useState(false);
  const [savingCharacterTerms, setSavingCharacterTerms] = useState<Record<string, boolean>>({});
  const [characterTermError, setCharacterTermError] = useState<string>();
  const characterTermLocksRef = useRef(new Set<string>());
  const fileInputRef = useRef<HTMLInputElement>(null);
  const swiperRef = useRef<SwiperClass>(undefined);
  const pendingCreateIdentityRef = useRef<Pick<CharacterInfo, 'characterId' | 'variant' | 'createdAt'>>(undefined);

  const {
    control,
    handleSubmit,
    formState: { errors, isSubmitting },
    watch,
    reset,
    getValues,
  } = useForm<CharacterCdo | CharacterInfo>({
    defaultValues: {
      title: '',
      contact: '',
      description: '',
      worldIntroduction: '',
      instruction: '',
      gender: 'other',
      name: '',
      showName: '',
      userId,
      worldLoreId: '', // Now required in CDO
      firstMessage: '', // Now included in CDO
      ...(mode === 'edit' && characterInfo ? characterInfo : {}),
    },
    mode: 'onBlur',
  });

  // State
  const [uploadedImages, setUploadedCharacterImages] = useState<UploadedCharacterImage[]>([]);
  const [selectedEmotion, setSelectedEmotion] = useState<EmotionValue>(DEFAULT_EMOTION);
  const [cropModalOpen, setCropModalOpen] = useState(false);
  const [pendingImageFile, setPendingImageFile] = useState<File>();
  const [modalImageUrl, setModalImageUrl] = useState<string>('');
  const [lastUploadedEmotion, setLastUploadedEmotion] = useState<string>();
  const [uploadProgress, setUploadProgress] = useState<{ completed: number; total: number }>();
  const [isLoreOpen, setIsLoreOpen] = useState(false);

  // 🎨 Helper Functions
  const getEmotionKey = (emotionName: string): number => {
    const option = getEmotionSelectLabel().find((opt) => opt.key === emotionName);
    return option ? option.emotionKey : 0;
  };

  // Effects
  useEffect(() => {
    if (mode === 'edit' && characterInfo && initialIdRef.current !== characterInfo.characterId) {
      identityGenerationRef.current += 1;
      initialIdRef.current = characterInfo.characterId;
      originalCharacterRef.current = characterInfo;
      reconciledCharacterRef.current = undefined;
      setConflict(false);
      setLatest(undefined);
      savedVersionRef.current = characterInfo.updatedAt;
      reset({ ...characterInfo });
    }
  }, [mode, characterInfo, reset]);

  useEffect(() => {
    if (mode === 'edit' && characterInfo?.characterId && imagesIdRef.current !== characterInfo.characterId) {
      imagesIdRef.current = characterInfo.characterId;
      const entries: UploadedCharacterImage[] = getStoredCharacterImageRows(
        getEmotionSelectLabel(),
        portraitUrls,
        avatarUrls,
      );
      setUploadedCharacterImages(entries);
    }
  }, [mode, characterInfo, portraitUrls, avatarUrls]);

  useEffect(() => {
    if (swiperRef.current && uploadedImages.length > 0) {
      swiperRef.current.slideTo(uploadedImages.length - 1);
    }
  }, [uploadedImages]);

  // 🎨 Improved auto-slide effect
  useEffect(() => {
    if (!lastUploadedEmotion || !swiperRef.current) return;

    const visibleImages = getVisibleImages(uploadedImages);
    const targetIndex = visibleImages.findIndex((img) => img.emotion === lastUploadedEmotion);

    if (targetIndex >= 0) {
      setTimeout(() => {
        swiperRef.current?.slideTo(targetIndex);
      }, AUTO_SLIDE_DELAY);
    }

    setLastUploadedEmotion(undefined);
  }, [uploadedImages, lastUploadedEmotion]);

  useEffect(() => {
    return () => {
      // Clean up any data URLs and blob URLs when component unmounts
      uploadedImages.forEach((img) => {
        if (img.preview.startsWith('blob:')) {
          URL.revokeObjectURL(img.preview);
        }
        cleanupBlobUrl(img.avatarPreview);
      });

      // Clean up modal image URL
      if (modalImageUrl && modalImageUrl.startsWith('blob:')) {
        URL.revokeObjectURL(modalImageUrl);
      }
    };
  }, []);

  // 🎨 Cleaner image upload handler
  const handleImageUpload = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;

    // Use shared validation
    if (!SUPPORTED_IMAGE_MIMETYPES.includes(file.type as any)) {
      return addToast(getLangAlertText(LANG_KEYS.INVALID_FILE_TYPE), 'error');
    }
    if (file.size > LIMIT_5MB) {
      return addToast(getLangAlertText(LANG_KEYS.FILE_TOO_LARGE), 'error');
    }

    const reader = new FileReader();
    reader.onload = (e) => {
      const result = e.target?.result as string;
      if (!result) return;

      setModalImageUrl(result);
      setPendingImageFile(file);
      setCropModalOpen(true);
    };
    reader.onerror = () => addToast(getLangText(LANG_KEYS.I18N_IMAGE_READ_ERROR), 'error');
    reader.readAsDataURL(file);

    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const handleRemoveImage = (emotion: string) => {
    setUploadedCharacterImages((prev) => {
      const idx = prev.findIndex((img) => img.emotion === emotion);
      if (idx < 0) return prev;
      const next = [...prev];
      const item = next[idx];

      if (mode === 'create') {
        if (item.preview.startsWith('blob:')) URL.revokeObjectURL(item.preview);
        cleanupBlobUrl(item.avatarPreview);
        return next.filter((img) => img.emotion !== emotion);
      } else {
        // edit: mark delete unless this is a new file in this session
        if (item.file) {
          if (item.preview.startsWith('blob:')) URL.revokeObjectURL(item.preview);
          cleanupBlobUrl(item.avatarPreview);
          return next.filter((img) => img.emotion !== emotion);
        }
        next[idx] = { ...item, toDelete: true };
        return next;
      }
    });
  };

  // 🎨 Enhanced crop complete handler with better error handling
  const handleCropComplete = async (croppedBlob: Blob) => {
    if (!pendingImageFile) return;

    try {
      const croppedImage = processCroppedImage(croppedBlob, pendingImageFile.name);
      // Previously the 5:7 canvas crop provided the portrait file and the avatar crop source.

      const portraitPreview = URL.createObjectURL(pendingImageFile);
      const idx = uploadedImages.findIndex((img) => img.emotion === selectedEmotion);
      const newImage: UploadedCharacterImage = {
        file: pendingImageFile,
        avatarFile: croppedImage.file,
        emotion: selectedEmotion,
        emotionKey: getEmotionKey(selectedEmotion),
        preview: portraitPreview,
        avatarPreview: croppedImage.previewUrl,
        toDelete: false,
      };

      setUploadedCharacterImages((prev) => {
        const next = [...prev];
        if (idx >= 0) {
          cleanupBlobUrl(next[idx].preview); // Use utility
          cleanupBlobUrl(next[idx].avatarPreview);
          next[idx] = newImage;
        } else {
          next.push(newImage);
        }
        return next;
      });

      setLastUploadedEmotion(selectedEmotion);

      if (mode === 'edit' && characterInfo?.characterId) {
        const result = await runRetriableQueue(
          [newImage],
          async (image) => uploadImagePair(characterInfo.characterId, image),
          {
            concurrency: 1,
            maxAttempts: IMAGE_UPLOAD_MAX_ATTEMPTS,
            retryDelayMs: IMAGE_UPLOAD_RETRY_DELAY_MS,
          },
        );

        if (result.failed.length > 0) {
          console.error('Image upload failed after retries:', result.failed[0].error);
          addToast(getLangText(LANG_KEYS.I18N_IMAGE_RETRY_ERROR), 'error');
        } else {
          setUploadedCharacterImages((previous) =>
            previous.map((image) =>
              image.emotionKey === newImage.emotionKey ? { ...image, file: undefined, avatarFile: undefined } : image,
            ),
          );
          await refreshCharacterImages(characterInfo.characterId);
          addToast(
            formatLang(LANG_KEYS.I18N_EMOTION_IMAGE_SAVED, { name: getEmotionLabel(selectedEmotion) }),
            'success',
            TOAST_DURATION,
          );
        }
      } else {
        addToast(
          `${getLangText(emotionToLangKey(selectedEmotion))} ${getLangAlertText(LANG_KEYS.IMAGE_STAGED_FOR)}`,
          'success',
          TOAST_DURATION,
        );
      }
    } catch (error) {
      console.error('Error in crop completion:', error);
      addToast(getLangText(LANG_KEYS.I18N_IMAGE_PROCESS_ERROR), 'error');
    } finally {
      setPendingImageFile(undefined);
      setModalImageUrl('');
      setCropModalOpen(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const handleModalClose = () => {
    setCropModalOpen(false);
    setPendingImageFile(undefined);
    setModalImageUrl('');
  };

  const uploadImagePair = async (characterId: string, image: UploadedCharacterImage): Promise<void> => {
    const formData = new FormData();
    formData.append('image', image.file!);
    formData.append('avatar', image.avatarFile!);
    formData.append('characterId', characterId);
    formData.append('emotionKey', image.emotionKey.toString());
    await uploadCharacterImage(formData);
  };

  const uploadImagePairs = async (characterId: string, images: UploadedCharacterImage[]): Promise<number> => {
    const candidates = images.filter((img) => img.file && img.avatarFile && !img.toDelete);
    if (candidates.length === 0) return 0;

    setUploadProgress({ completed: 0, total: candidates.length });
    const result = await runRetriableQueue(
      candidates,
      async (image) => {
        await uploadImagePair(characterId, image);
      },
      {
        concurrency: IMAGE_UPLOAD_CONCURRENCY,
        maxAttempts: IMAGE_UPLOAD_MAX_ATTEMPTS,
        retryDelayMs: IMAGE_UPLOAD_RETRY_DELAY_MS,
        onProgress: (completed, total) => setUploadProgress({ completed, total }),
      },
    );
    setUploadProgress(undefined);

    if (result.failed.length > 0) {
      const succeededEmotionKeys = new Set(result.succeeded.map((image) => image.emotionKey));
      setUploadedCharacterImages((previous) =>
        previous.map((image) =>
          succeededEmotionKeys.has(image.emotionKey) ? { ...image, file: undefined, avatarFile: undefined } : image,
        ),
      );
      throw new Error(
        `${result.failed.length} of ${candidates.length} image pairs could not be saved after retries. Save again to resume the remaining images.`,
      );
    }

    return candidates.length;
  };

  const uploadPortraits = async (characterId: string, images: UploadedCharacterImage[]): Promise<void> => {
    await createCharacterFolder({ characterId });
    await uploadImagePairs(characterId, images);
    await refreshCharacterImages(characterId);
  };

  const applyPortraitDiffs = async (characterId: string): Promise<void> => {
    const deletions = uploadedImages.filter((img) => img.toDelete);
    for (const image of deletions) {
      await deleteCharacterImage({ characterId, emotionKey: image.emotionKey });
    }

    const uploadedCount = await uploadImagePairs(characterId, uploadedImages);

    if (deletions.length > 0 || uploadedCount > 0) {
      await refreshCharacterImages(characterId);
    }
  };

  const onSubmit = async (data: CharacterCdo | CharacterInfo) => {
    const generation = identityGenerationRef.current;
    try {
      let payload: CharacterInfo;

      if (mode === 'edit' && isCharacterInfo(data)) {
        payload = { ...data };
      } else {
        payload = createBasicCharacterInfo(data);
        if (pendingCreateIdentityRef.current) {
          payload = { ...payload, ...pendingCreateIdentityRef.current };
        } else {
          pendingCreateIdentityRef.current = {
            characterId: payload.characterId,
            variant: payload.variant,
            createdAt: payload.createdAt,
          };
        }
      }

      const response = await storeCharacter(
        characterEditPayload(payload, savedVersionRef.current, mode === 'create', reconciledCharacterRef.current),
      );
      if (generation !== identityGenerationRef.current) return;
      savedVersionRef.current = response.updatedAt;
      const { characterId } = response;

      if (mode === 'create') {
        await uploadPortraits(characterId, uploadedImages);
      } else {
        await applyPortraitDiffs(characterId);
      }
      pendingCreateIdentityRef.current = undefined;
      onSuccess(characterId);
    } catch (error) {
      setUploadProgress(undefined);
      if (generation !== identityGenerationRef.current) return;
      if (isEditorConflict(error)) {
        setConflict(true);
        setLatest(undefined);
        return;
      }
      const message = getClientErrorMessage(error, getLangText(LANG_KEYS.I18N_CHARACTER_SAVE_ERROR));
      addToast(message, 'error');
    }
  };
  const saveCharacterTerm = async () => {
    if (!characterInfo?.characterId || !termDraft.koreanTerm.trim() || !termDraft.englishTerm.trim()) return;
    const lock = 'add';
    if (characterTermLocksRef.current.has(lock)) return;
    characterTermLocksRef.current.add(lock);
    setAddingCharacterTerm(true);
    setCharacterTermError(undefined);
    try {
      await termApi.storeCharacterTerm({
        characterId: characterInfo.characterId,
        koreanTerm: termDraft.koreanTerm.trim(),
        initialTerm: termDraft.englishTerm.trim(),
      });
      setTermDraft({ koreanTerm: '', englishTerm: '' });
      await characterTermsQuery.refetch();
    } catch (error) {
      setCharacterTermError(getClientErrorMessage(error, getLangText(LANG_KEYS.I18N_TERM_SAVE_ERROR)));
    } finally {
      characterTermLocksRef.current.delete(lock);
      setAddingCharacterTerm(false);
    }
  };
  const saveExistingCharacterTerm = async (termId: string) => {
    const term = characterTermsQuery.data?.characterTermInfos.find((item) => item.termId === termId);
    const edit = termEdits[termId];
    if (!term || !edit?.koreanTerm.trim() || !edit.englishTerm.trim()) return;
    if (characterTermLocksRef.current.has(termId)) return;
    characterTermLocksRef.current.add(termId);
    setSavingCharacterTerms((current) => ({ ...current, [termId]: true }));
    setCharacterTermError(undefined);
    try {
      await termApi.storeCharacterTerm({
        ...term,
        koreanTerm: edit.koreanTerm.trim(),
        englishTerm: edit.englishTerm.trim(),
      });
      await characterTermsQuery.refetch();
    } catch (error) {
      setCharacterTermError(getClientErrorMessage(error, getLangText(LANG_KEYS.I18N_TERM_SAVE_ERROR)));
    } finally {
      characterTermLocksRef.current.delete(termId);
      setSavingCharacterTerms((current) => ({ ...current, [termId]: false }));
    }
  };
  // 🎨 Helper variables for cleaner JSX
  const visibleImages = getVisibleImages(uploadedImages);
  const hasImages = visibleImages.length > 0;
  const formTitle =
    mode === 'edit'
      ? watch('showName') || getLangText(LANG_KEYS.EDIT_CHARACTER)
      : watch('showName') || getLangText(LANG_KEYS.NEW_CHARACTER);
  const formSubtitle = watch('title') || getLangText(LANG_KEYS.TITLE_GUIDANCE);
  const baseSubmitButtonText = isSubmitting
    ? mode === 'edit'
      ? getLangText(LANG_KEYS.UPDATING)
      : getLangText(LANG_KEYS.CREATING)
    : mode === 'edit'
      ? getLangText(LANG_KEYS.UPDATE)
      : getLangText(LANG_KEYS.CREATE);
  const submitButtonText = uploadProgress
    ? `${baseSubmitButtonText} (${uploadProgress.completed}/${uploadProgress.total})`
    : baseSubmitButtonText;

  return (
    <GlassPaper key="character-form" className="paper">
      <form onSubmit={handleSubmit(onSubmit)}>
        {conflict && (
          <Alert severity="warning">
            {getLangText(LANG_KEYS.I18N_EDIT_CONFLICT, lang)}
            <GlassButton
              type="button"
              onClick={async () => {
                const generation = identityGenerationRef.current;
                try {
                  const response = await apiClient.get(
                    genApiUrl('character', 'getCharacter', [
                      characterInfo?.characterId ?? pendingCreateIdentityRef.current?.characterId ?? '',
                    ]),
                  );
                  if (
                    generation === identityGenerationRef.current &&
                    (initialIdRef.current === response.data.characterInfo?.characterId ||
                      (!initialIdRef.current &&
                        pendingCreateIdentityRef.current?.characterId === response.data.characterInfo?.characterId))
                  ) {
                    setLatest(response.data.characterInfo);
                  }
                } catch {
                  if (generation !== identityGenerationRef.current) return;
                  addToast(getLangText(LANG_KEYS.I18N_LATEST_FAILED), 'error');
                }
              }}
            >
              {getLangText(LANG_KEYS.I18N_REVIEW_LATEST)}
            </GlassButton>
            {latest && (
              <>
                <Box sx={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: 240, overflow: 'auto' }}>
                  {(
                    [
                      ['showName', LANG_KEYS.SHOWNAME],
                      ['name', LANG_KEYS.NAME],
                      ['gender', LANG_KEYS.GENDER],
                      ['title', LANG_KEYS.TITLE],
                      ['contact', LANG_KEYS.CONTACT],
                      ['description', LANG_KEYS.DESCRIPTION],
                      ['worldIntroduction', LANG_KEYS.WORLD_INTRODUCTION],
                      ['instruction', LANG_KEYS.INSTRUCTION],
                      ['firstMessage', LANG_KEYS.FIRST_MESSAGE],
                    ] as const
                  ).map(([field, label]) => (
                    <Box key={field}>
                      <strong>{getLangText(label)}</strong>
                      <Typography component="div" sx={{ whiteSpace: 'pre-wrap' }}>
                        {latest[field]}
                      </Typography>
                    </Box>
                  ))}
                </Box>
                <GlassButton
                  type="button"
                  onClick={() => {
                    const current = getValues();
                    if (originalCharacterRef.current && isCharacterInfo(current)) {
                      reset(reconcileCharacter(originalCharacterRef.current, current, latest));
                    }
                    originalCharacterRef.current = latest;
                    savedVersionRef.current = latest.updatedAt;
                    reconciledCharacterRef.current = latest;
                    setConflict(false);
                    setLatest(undefined);
                  }}
                >
                  {getLangText(LANG_KEYS.I18N_CONTINUE_DRAFT)}
                </GlassButton>
              </>
            )}
          </Alert>
        )}
        <Grid container spacing={containerSpacing}>
          {/* Left Column */}
          <Grid
            size={{ xs: 12, md: 4 }}
            sx={{ position: { md: 'sticky' }, top: (theme) => theme.spacing(2), alignSelf: 'flex-start' }}
          >
            <Box sx={{ height: '100%', width: '100%', display: 'flex', flexDirection: 'column', gap: 2 }}>
              {/* Image Preview */}
              <Box sx={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                {hasImages ? (
                  <Box sx={{ width: '100%', height: '100%', overflow: 'visible' }}>
                    <Swiper
                      onSwiper={(swiper) => {
                        swiperRef.current = swiper;
                      }}
                      modules={[Pagination, A11y, EffectFade, Mousewheel]}
                      slidesPerView={1}
                      loop={false}
                      effect="fade"
                      fadeEffect={{ crossFade: true }}
                      style={{ overflow: 'visible' }}
                      pagination={{ clickable: true }}
                      mousewheel={{ forceToAxis: true, sensitivity: 1, releaseOnEdges: true, invert: true }}
                    >
                      {visibleImages.map((image) => (
                        <SwiperSlide key={image.emotion}>
                          <Box sx={{ display: 'flex', justifyContent: 'center', width: '100%' }}>
                            <PortraitWithChip
                              imageUrl={image.preview}
                              label={getEmotionLabel(image.emotion)}
                              bottomRightOverlay={
                                image.avatarPreview ? (
                                  <Avatar
                                    src={image.avatarPreview}
                                    alt={formatLang(LANG_KEYS.I18N_AVATAR_ALT, {
                                      name: getEmotionLabel(image.emotion),
                                    })}
                                    sx={{
                                      position: 'absolute',
                                      right: 8,
                                      bottom: 8,
                                      width: 64,
                                      height: 64,
                                      border: 2,
                                      borderColor: 'background.paper',
                                    }}
                                  />
                                ) : (
                                  <Chip
                                    label={getLangText(LANG_KEYS.AVATAR_MISSING)}
                                    color="warning"
                                    size="small"
                                    sx={{ position: 'absolute', right: 8, bottom: 8 }}
                                  />
                                )
                              }
                            />
                          </Box>
                        </SwiperSlide>
                      ))}
                    </Swiper>
                  </Box>
                ) : (
                  <Box
                    width="100%"
                    height={EMPTY_IMAGE_HEIGHT}
                    bgcolor="rgba(255,255,255,0.1)"
                    borderRadius={3}
                    display="flex"
                    alignItems="center"
                    justifyContent="center"
                    border="2px dashed rgba(255,255,255,0.3)"
                  >
                    <Typography variant="body2" color="text.secondary" textAlign="center">
                      {getLangText(LANG_KEYS.NO_IMAGES)}
                    </Typography>
                  </Box>
                )}
              </Box>

              {/* Upload Controls */}
              <GlassCard variant="outlined">
                <Typography color="secondary" variant="h6" gutterBottom>
                  {getLangText(LANG_KEYS.PORTRAIT)}
                </Typography>
                <FormControl fullWidth sx={{ mt: 1, mb: 2 }}>
                  <InputLabel>{getLangText(LANG_KEYS.EMOTION)}</InputLabel>
                  <GlassSelect
                    value={selectedEmotion}
                    onChange={(e) => setSelectedEmotion(e.target.value as EmotionValue)}
                    inputProps={{ 'aria-label': getLangText(LANG_KEYS.EMOTION) }}
                  >
                    {getEmotionSelectLabel().map((opt) => (
                      <MenuItem key={opt.key} value={opt.key}>
                        {opt.label}
                      </MenuItem>
                    ))}
                  </GlassSelect>
                </FormControl>
                <input
                  type="file"
                  ref={fileInputRef}
                  onChange={handleImageUpload}
                  accept={getImageInputAccept()}
                  style={{ display: 'none' }}
                />
                <GlassButton
                  fullWidth
                  startIcon={<CloudUpload />}
                  onClick={() => fileInputRef.current?.click()}
                  colorVariant="secondary"
                  sx={{ mb: 2 }}
                >
                  {getLangText(LANG_KEYS.SELECT_IMAGE)}
                </GlassButton>
                {hasImages && (
                  <Stack direction="row" flexWrap="wrap" gap={1}>
                    {visibleImages.map((img) => (
                      <Chip
                        key={img.emotion}
                        label={getEmotionLabel(img.emotion)}
                        onDelete={() => handleRemoveImage(img.emotion)}
                        color="primary"
                        variant="outlined"
                        size="small"
                      />
                    ))}
                  </Stack>
                )}
              </GlassCard>
            </Box>
          </Grid>

          {/* Right Column */}
          <Grid size={{ xs: 12, md: 8 }}>
            <Box display="flex" flexDirection="column" gap={2}>
              {/* Header */}
              <GlassCard variant="outlined">
                <RomanticTitle hover variant="h4" color="secondary" colorVariant="primary" gutterBottom>
                  {formTitle}
                </RomanticTitle>
                <Typography variant="body2" color="text.secondary" mt={1} ml={2}>
                  {formSubtitle}
                </Typography>
              </GlassCard>

              {mode === 'edit' && characterInfo ? (
                <GlassCard variant="outlined">
                  <Box
                    sx={{
                      display: 'flex',
                      alignItems: { xs: 'stretch', sm: 'center' },
                      justifyContent: 'space-between',
                      flexDirection: { xs: 'column', sm: 'row' },
                      gap: 2,
                    }}
                  >
                    <Box>
                      <Typography variant="h6" color="secondary">
                        {getLangText(LANG_KEYS.CHARACTER_LORE)}
                      </Typography>
                    </Box>
                    <GlassButton
                      colorVariant="silver"
                      variant="outlined"
                      startIcon={<AutoStoriesOutlinedIcon />}
                      onClick={() => setIsLoreOpen(true)}
                    >
                      {getLangText(LANG_KEYS.MANAGE_LORE)}
                    </GlassButton>
                  </Box>
                </GlassCard>
              ) : null}

              {/* Basic Info Section */}
              <GlassCard variant="outlined">
                <Typography variant="h6" color="secondary" gutterBottom>
                  {getLangText(LANG_KEYS.BASIC_INFO)}
                </Typography>
                <Grid container spacing={2}>
                  <Grid size={{ xs: 12, sm: 5 }}>
                    <Controller
                      name="showName"
                      control={control}
                      rules={{ required: getLangText(LANG_KEYS.SHOW_NAME_REQUIRED) }}
                      render={({ field }) => (
                        <TextField
                          {...field}
                          fullWidth
                          label={getLangText(LANG_KEYS.SHOWNAME)}
                          error={!!errors.showName}
                          helperText={errors.showName?.message}
                          placeholder={getLangText(LANG_KEYS.SHOW_NAME_PLACEHOLDER)}
                          required
                        />
                      )}
                    />
                  </Grid>
                  <Grid size={{ xs: 12, sm: 7 }}>
                    <Controller
                      name="name"
                      control={control}
                      rules={{ required: getLangText(LANG_KEYS.NAME_REQUIRED) }}
                      render={({ field }) => (
                        <TextField
                          {...field}
                          fullWidth
                          label={getLangText(LANG_KEYS.NAME)}
                          error={!!errors.name}
                          helperText={errors.name?.message}
                          placeholder={getLangText(LANG_KEYS.NAME_PLACEHOLDER)}
                          required
                        />
                      )}
                    />
                  </Grid>
                  <Grid size={{ xs: 12, sm: 5 }}>
                    <Controller
                      name="gender"
                      control={control}
                      rules={{ required: getLangText(LANG_KEYS.GENDER_REQUIRED) }}
                      render={({ field }) => (
                        <FormControl fullWidth required error={!!errors.gender}>
                          <InputLabel>{getLangText(LANG_KEYS.GENDER)}</InputLabel>
                          <Select {...field}>
                            {getGenderSelectLabel().map((opt) => (
                              <MenuItem key={opt.key} value={opt.key}>
                                {opt.label}
                              </MenuItem>
                            ))}
                          </Select>
                          {errors.gender && <FormHelperText>{errors.gender.message}</FormHelperText>}
                        </FormControl>
                      )}
                    />
                  </Grid>
                  <Grid size={{ xs: 12, sm: 7 }}>
                    <Controller
                      name="contact"
                      control={control}
                      render={({ field }) => (
                        <TextField
                          {...field}
                          fullWidth
                          label={getLangText(LANG_KEYS.CONTACT)}
                          placeholder={getLangText(LANG_KEYS.CONTACT_PLACEHOLDER)}
                        />
                      )}
                    />
                  </Grid>
                  <Grid size={{ xs: 12 }}>
                    <Controller
                      name="title"
                      control={control}
                      rules={{ required: getLangText(LANG_KEYS.TITLE_REQUIRED) }}
                      render={({ field }) => (
                        <TextField
                          {...field}
                          fullWidth
                          label={getLangText(LANG_KEYS.TITLE)}
                          error={!!errors.title}
                          helperText={errors.title?.message}
                          placeholder={getLangText(LANG_KEYS.TITLE_PLACEHOLDER)}
                          required
                          slotProps={{ htmlInput: { maxLength: REQUEST_CHARACTER_LIMIT } }}
                        />
                      )}
                    />
                  </Grid>
                </Grid>
              </GlassCard>

              {/* Character Detail Section */}
              <GlassCard variant="outlined">
                <Typography variant="h6" color="secondary" gutterBottom>
                  {getLangText(LANG_KEYS.CHARACTER_DETAIL)}
                </Typography>
                <Grid container spacing={2}>
                  <Grid size={{ xs: 12 }}>
                    <Controller
                      name="worldIntroduction"
                      control={control}
                      rules={{ required: getLangText(LANG_KEYS.WORLD_INTRODUCTION_REQUIRED) }}
                      render={({ field }) => (
                        <TextField
                          {...field}
                          fullWidth
                          label={getLangText(LANG_KEYS.WORLD_INTRODUCTION)}
                          multiline
                          minRows={3}
                          maxRows={10}
                          error={!!errors.worldIntroduction}
                          helperText={
                            errors.worldIntroduction?.message || getLangText(LANG_KEYS.WORLD_INTRODUCTION_HELPER)
                          }
                          placeholder={getLangText(LANG_KEYS.WORLD_INTRODUCTION_PLACEHOLDER)}
                          required
                        />
                      )}
                    />
                  </Grid>

                  <Grid size={{ xs: 12 }}>
                    <Controller
                      name="description"
                      control={control}
                      rules={{ required: getLangText(LANG_KEYS.DESCRIPTION_REQUIRED) }}
                      render={({ field }) => (
                        <TextField
                          {...field}
                          fullWidth
                          label={getLangText(LANG_KEYS.DESCRIPTION)}
                          multiline
                          minRows={3}
                          maxRows={10}
                          error={!!errors.description}
                          helperText={errors.description?.message || getLangText(LANG_KEYS.DESCRIPTION_HELPER)}
                          placeholder={getLangText(LANG_KEYS.DESCRIPTION_PLACEHOLDER)}
                          required
                        />
                      )}
                    />
                  </Grid>

                  {/* Instruction field */}
                  <Grid size={{ xs: 12 }}>
                    <Controller
                      name="instruction"
                      control={control}
                      render={({ field }) => (
                        <TextField
                          {...field}
                          fullWidth
                          label={getLangText(LANG_KEYS.INSTRUCTION)}
                          multiline
                          minRows={3}
                          maxRows={10}
                          helperText={getLangText(LANG_KEYS.INSTRUCTION_HELPER)}
                          placeholder={getLangText(LANG_KEYS.INSTRUCTION_PLACEHOLDER)}
                        />
                      )}
                    />
                  </Grid>

                  {/* World Lore field */}
                  {/* <Grid size={{ xs: 12 }}>
										<Controller
											name="instruction"
											control={control}
											rules={{ required: getLangText(LANG_KEYS.INSTRUCTION_REQUIRED) }}
											render={({ field }) => (
												<TextField
													{...field}
													fullWidth
													label={getLangText(LANG_KEYS.INSTRUCTION)}
													multiline
													minRows={3}
													maxRows={10}
													error={!!errors.instruction}
													helperText={errors.instruction?.message || getLangText(LANG_KEYS.INSTRUCTION_HELPER)}
													placeholder={getLangText(LANG_KEYS.INSTRUCTION_PLACEHOLDER)}
													required
												/>
											)}
										/>
									</Grid> */}

                  {/* First Message field */}
                  <Grid size={{ xs: 12 }}>
                    <Controller
                      name="firstMessage"
                      control={control}
                      rules={{ required: getLangText(LANG_KEYS.FIRST_MESSAGE_REQUIRED) }}
                      render={({ field }) => (
                        <TextField
                          {...field}
                          fullWidth
                          label={getLangText(LANG_KEYS.FIRST_MESSAGE)}
                          multiline
                          minRows={2}
                          maxRows={6}
                          error={!!errors.firstMessage}
                          helperText={errors.firstMessage?.message || getLangText(LANG_KEYS.FIRST_MESSAGE_HELPER)}
                          placeholder={getLangText(LANG_KEYS.FIRST_MESSAGE_PLACEHOLDER)}
                          required
                          slotProps={{ htmlInput: { maxLength: REQUEST_CHARACTER_LIMIT } }}
                        />
                      )}
                    />
                  </Grid>
                </Grid>
              </GlassCard>

              {/* Action Buttons */}
              {mode === 'edit' && characterInfo ? (
                <Accordion disableGutters sx={{ mt: 2 }}>
                  <AccordionSummary expandIcon={<ExpandMoreIcon />}>
                    <Typography fontWeight={700}>{getLangText(LANG_KEYS.I18N_CHARACTER_TERMS)}</Typography>
                  </AccordionSummary>
                  <AccordionDetails>
                    <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>
                      {getLangText(LANG_KEYS.I18N_CHARACTER_TERMS_HELP)}
                    </Typography>
                    {characterTermError ? (
                      <Alert severity="error" sx={{ mb: 1 }}>
                        {characterTermError}
                      </Alert>
                    ) : null}
                    <Stack spacing={1}>
                      {(characterTermsQuery.data?.characterTermInfos ?? []).map((term) => {
                        const edit = termEdits[term.termId] ?? {
                          koreanTerm: term.koreanTerm,
                          englishTerm: term.englishTerm,
                        };
                        return (
                          <Stack key={term.termId} direction={{ xs: 'column', sm: 'row' }} spacing={1}>
                            <TextField
                              size="small"
                              label={getLangText(LANG_KEYS.I18N_KOREAN_TERM)}
                              value={edit.koreanTerm}
                              disabled={Boolean(savingCharacterTerms[term.termId])}
                              onChange={(event) =>
                                setTermEdits({
                                  ...termEdits,
                                  [term.termId]: { ...edit, koreanTerm: event.target.value },
                                })
                              }
                              fullWidth
                            />
                            <TextField
                              size="small"
                              label={getLangText(LANG_KEYS.I18N_ENGLISH_TERM)}
                              value={edit.englishTerm}
                              disabled={Boolean(savingCharacterTerms[term.termId])}
                              onChange={(event) =>
                                setTermEdits({
                                  ...termEdits,
                                  [term.termId]: { ...edit, englishTerm: event.target.value },
                                })
                              }
                              fullWidth
                            />
                            {userId === characterInfo.userId ? (
                              <GlassButton
                                onClick={() => void saveExistingCharacterTerm(term.termId)}
                                disabled={Boolean(savingCharacterTerms[term.termId])}
                                loading={Boolean(savingCharacterTerms[term.termId])}
                              >
                                {savingCharacterTerms[term.termId]
                                  ? getLangText(LANG_KEYS.SAVING)
                                  : getLangText(LANG_KEYS.SAVE)}
                              </GlassButton>
                            ) : null}
                          </Stack>
                        );
                      })}
                      {userId === characterInfo.userId ? (
                        <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1} sx={{ mt: 1 }}>
                          <TextField
                            size="small"
                            label={getLangText(LANG_KEYS.I18N_KOREAN_TERM)}
                            value={termDraft.koreanTerm}
                            disabled={addingCharacterTerm}
                            onChange={(event) => setTermDraft({ ...termDraft, koreanTerm: event.target.value })}
                          />
                          <TextField
                            size="small"
                            label={getLangText(LANG_KEYS.I18N_ENGLISH_TERM)}
                            value={termDraft.englishTerm}
                            disabled={addingCharacterTerm}
                            onChange={(event) => setTermDraft({ ...termDraft, englishTerm: event.target.value })}
                          />
                          <GlassButton
                            onClick={() => void saveCharacterTerm()}
                            disabled={
                              addingCharacterTerm || !termDraft.koreanTerm.trim() || !termDraft.englishTerm.trim()
                            }
                            loading={addingCharacterTerm}
                          >
                            {addingCharacterTerm ? getLangText(LANG_KEYS.SAVING) : getLangText(LANG_KEYS.I18N_ADD)}
                          </GlassButton>
                        </Stack>
                      ) : null}
                    </Stack>
                  </AccordionDetails>
                </Accordion>
              ) : null}
              <Box display="flex" gap={2} justifyContent="flex-end">
                <GlassButton colorVariant="silver" variant="outlined" onClick={onCancel} disabled={isSubmitting}>
                  {getLangText(LANG_KEYS.CANCEL)}
                </GlassButton>
                <SolidMetallicButton colorVariant="gold" type="submit" disabled={isSubmitting} loading={isSubmitting}>
                  {submitButtonText}
                </SolidMetallicButton>
              </Box>
            </Box>
          </Grid>
        </Grid>

        {/* Crop Modal */}
        {pendingImageFile && modalImageUrl && (
          <ImageCropModal
            imageSrc={modalImageUrl}
            open={cropModalOpen}
            onClose={handleModalClose}
            onCropComplete={handleCropComplete}
            aspect={getCharacterCropAspect()}
            outputSize={getCharacterCropOutputSize()}
            title={getLangText(LANG_KEYS.CROP_EMOTION_AVATAR)}
          />
        )}
      </form>
      {mode === 'edit' && characterInfo ? (
        <LoreManagerDialog
          open={isLoreOpen}
          onClose={() => setIsLoreOpen(false)}
          userId={userId}
          characterId={characterInfo.characterId}
        />
      ) : null}
    </GlassPaper>
  );
};
