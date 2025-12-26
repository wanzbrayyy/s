const express = require('express');
const router = express.Router();
const Code = require('../models/code');
const User = require('../models/user');
const Comment = require('../models/comment');
const Notification = require('../models/notification');
const notificationAPI_Server = require('../config/notificationapi_server');
// Cloudinary dihapus, diganti konfigurasi Multer & Catbox
const { isLoggedIn, isAuthor } = require('../middleware');
const tmp = require('tmp');
const fs = require('fs-extra');
const path = require('path');
const axios = require('axios');
const mongoose = require('mongoose');
const multer = require('multer');
const FormData = require('form-data');

// --- KONFIGURASI CATBOX ---
const CATBOX_USERHASH = 'd7eed82ae3aece8a4b6f473dd';
const CATBOX_API_URL = 'https://catbox.moe/user/api.php';

// Konfigurasi Multer untuk penyimpanan sementara
const upload = multer({ dest: 'temp_uploads/' });

// Pastikan folder temp ada
fs.ensureDirSync('temp_uploads');

// --- FUNGSI BANTUAN ---

function getFileExtensionForSnippet(language) {
  const langMap = {
    'javascript': '.js', 'python': '.py', 'htmlmixed': '.html', 'html': '.html',
    'css': '.css', 'java': '.java', 'c': '.c', 'cpp': '.cpp',
    'php': '.php', 'ruby': '.rb', 'go': '.go', 'rust': '.rs', 'swift': '.swift',
    'kotlin': '.kt', 'sql': '.sql', 'markdown': '.md', 'json': '.json',
    'yaml': '.yml', 'shell': '.sh', 'plaintext': '.txt'
  };
  return langMap[language] || '.txt';
}

async function uploadToCatbox(filePath) {
    try {
        const formData = new FormData();
        formData.append('reqtype', 'fileupload');
        formData.append('userhash', CATBOX_USERHASH);
        formData.append('fileToUpload', fs.createReadStream(filePath));

        const response = await axios.post(CATBOX_API_URL, formData, {
            headers: {
                ...formData.getHeaders()
            },
            maxBodyLength: Infinity,
            maxContentLength: Infinity
        });

        // Catbox mengembalikan raw URL string
        return response.data; 
    } catch (error) {
        console.error('Catbox Upload Error:', error.message);
        throw new Error('Failed to upload to Catbox.');
    }
}

async function deleteFromCatbox(fileUrl) {
    if (!fileUrl) return;
    // Extract filename dari URL (misal: https://files.catbox.moe/abcde.png -> abcde.png)
    const fileName = fileUrl.split('/').pop();
    
    try {
        const formData = new FormData();
        formData.append('reqtype', 'deletefiles');
        formData.append('userhash', CATBOX_USERHASH);
        formData.append('files', fileName);

        await axios.post(CATBOX_API_URL, formData, {
            headers: {
                ...formData.getHeaders()
            }
        });
        console.log(`Deleted ${fileName} from Catbox.`);
    } catch (error) {
        console.error(`Catbox Deletion Error for ${fileName}:`, error.message);
    }
}

function getJudge0LanguageId(languageName) {
    const mapping = {
        'python': 71, 'javascript': 63, 'java': 62, 'c': 50, 'cpp': 54,
        'csharp': 51, 'php': 68, 'ruby': 72, 'go': 60, 'rust': 73,
        'swift': 83, 'kotlin': 78, 'sql': 82,
    };
    if (!languageName) return null;
    const normalizedLang = languageName.toLowerCase()
        .replace('htmlmixed', 'html')
        .replace('text/x-csrc', 'c')
        .replace('text/x-c++src', 'cpp')
        .replace('text/x-java', 'java');
    return mapping[normalizedLang] || null;
}

// --- RUTES ---

router.get('/upload', isLoggedIn, (req, res) => {
  res.render('upload', { pageTitle: `Upload Code - ${res.locals.SITE_NAME}`, code: {} });
});

router.post('/', isLoggedIn, upload.single('file'), async (req, res, next) => {
  let tempFileObject = null;
  let fileToCleanUp = null; // Path file upload fisik untuk dihapus nanti

  try {
    const { title, description, content: snippetContentFromForm, snippetLanguage, isPublic, importGistUrl, actionType } = req.body;

    // 1. IMPORT FROM GIST
    if (actionType === 'importGist') {
        if (!importGistUrl) {
            req.flash('error', 'GitHub Gist URL is required for import.');
            return res.redirect('/codes/upload');
        }
        const user = await User.findById(req.session.user._id).select('githubAccessToken').lean();
        if (!user || !user.githubAccessToken) {
            req.flash('error', 'Please link your GitHub account in profile settings to import Gists.');
            return res.redirect(`/${req.session.user.username.toLowerCase()}`);
        }
        const gistUrlParts = importGistUrl.trim().split('/');
        const gistId = gistUrlParts[gistUrlParts.length - 1].split('#')[0];

        if (!gistId) {
            req.flash('error', 'Invalid Gist URL format.');
            return res.redirect('/codes/upload');
        }
        
        const gistResponse = await axios.get(`https://api.github.com/gists/${gistId}`, {
            headers: { 'Authorization': `token ${user.githubAccessToken}`, 'Accept': 'application/vnd.github.v3+json' }
        });
        const gistData = gistResponse.data;
        if (!gistData.files || Object.keys(gistData.files).length === 0) {
            req.flash('error', 'The Gist is empty or files could not be retrieved.');
            return res.redirect('/codes/upload');
        }
        const firstFileName = Object.keys(gistData.files)[0];
        const gistFile = gistData.files[firstFileName];

        if (!gistFile || typeof gistFile.content === 'undefined') {
             req.flash('error', 'Could not retrieve content from the Gist file.');
             return res.redirect('/codes/upload');
        }
        
        const newCodeDataFromGist = {
            title: gistData.description || firstFileName || `Gist ${gistId}`,
            description: gistData.description || `Imported from Gist: ${importGistUrl}`,
            snippetLanguage: gistFile.language ? gistFile.language.toLowerCase() : 'plaintext',
            isPublic: gistData.public,
            uploader: req.session.user._id,
            isSnippetTextFile: true 
        };
        
        const sanitizedTitle = (newCodeDataFromGist.title).replace(/[^a-z0-9_.-]/gi, '_').substring(0, 50) || 'gist_snippet';
        const snippetFileExtension = getFileExtensionForSnippet(newCodeDataFromGist.snippetLanguage);
        const snippetFileName = `${sanitizedTitle}${snippetFileExtension}`;

        // Buat file temp untuk upload ke Catbox
        tempFileObject = tmp.fileSync({ postfix: snippetFileExtension });
        await fs.writeFile(tempFileObject.name, gistFile.content);

        const catboxUrl = await uploadToCatbox(tempFileObject.name);
        
        newCodeDataFromGist.fileUrl = catboxUrl;
        newCodeDataFromGist.fileName = snippetFileName;
        newCodeDataFromGist.fileType = `text/${newCodeDataFromGist.snippetLanguage === 'plaintext' ? 'plain' : newCodeDataFromGist.snippetLanguage}`;
        
        // Catbox tidak menggunakan publicId seperti Cloudinary, kita simpan URL saja
        // Field cloudinaryPublicId bisa dikosongkan atau dipakai untuk menyimpan filename catbox jika perlu
        newCodeDataFromGist.cloudinaryPublicId = catboxUrl.split('/').pop(); 

        const newCode = new Code(newCodeDataFromGist);
        await newCode.save();
        
        // Cleanup temp file
        if (tempFileObject) tempFileObject.removeCallback();

        req.flash('success', `Gist "${newCodeDataFromGist.title}" imported successfully!`);
        return res.redirect(`/codes/view/${newCode._id}`);
    }


    if (!snippetContentFromForm && !req.file) {
      req.flash('error', 'You must provide either code content or upload a file.');
      return res.redirect('/codes/upload');
    }

    const newCodeData = {
      title,
      description,
      snippetLanguage,
      isPublic: isPublic === 'on',
      uploader: req.session.user._id,
      isSnippetTextFile: false
    };

    // 2. FILE UPLOAD (via Form)
    if (req.file) {
      fileToCleanUp = req.file.path; // Path Multer temp
      const catboxUrl = await uploadToCatbox(req.file.path);

      newCodeData.fileUrl = catboxUrl;
      newCodeData.fileName = req.file.originalname;
      newCodeData.fileType = req.file.mimetype;
      newCodeData.cloudinaryPublicId = catboxUrl.split('/').pop();

      // Hapus file temp multer setelah upload sukses
      await fs.unlink(req.file.path);
      fileToCleanUp = null;

    } 
    // 3. SNIPPET TEXT (via Text Area)
    else if (snippetContentFromForm) {
      newCodeData.isSnippetTextFile = true;
      const sanitizedTitle = title.replace(/[^a-z0-9_.-]/gi, '_').substring(0,50) || 'snippet';
      const snippetFileExtension = getFileExtensionForSnippet(snippetLanguage);
      const snippetFileName = `${sanitizedTitle}${snippetFileExtension}`;
      
      tempFileObject = tmp.fileSync({ postfix: snippetFileExtension });
      await fs.writeFile(tempFileObject.name, snippetContentFromForm);

      const catboxUrl = await uploadToCatbox(tempFileObject.name);
      
      newCodeData.fileUrl = catboxUrl;
      newCodeData.fileName = snippetFileName;
      newCodeData.fileType = `text/${snippetLanguage === 'plaintext' ? 'plain' : snippetLanguage}`;
      newCodeData.cloudinaryPublicId = catboxUrl.split('/').pop();
      
      if (tempFileObject) tempFileObject.removeCallback();
    }

    const newCode = new Code(newCodeData);
    await newCode.save();

    // Notifikasi (Code tetap sama)
    try {
        const uploader = await User.findById(newCode.uploader).populate('followers', '_id').lean();
        if (uploader && uploader.followers && uploader.followers.length > 0) {
            const followerUserIds = uploader.followers.map(follower => follower._id.toString());
            
            const notificationPromises = followerUserIds.map(followerId => {
                return notificationAPI_Server.send({
                    notificationId: 'new_post_from_followed_user',
                    user: { id: followerId },
                    mergeTags: {
                        uploaderName: uploader.username,
                        postTitle: newCode.title,
                        postId: newCode._id.toString(),
                        postUrl: `${req.protocol}://${req.get('host')}/codes/view/${newCode._id}`
                    },
                     webPush: {
                        title: `New Post from ${uploader.username}!`,
                        message: `"${newCode.title}" was just shared. Click to view.`,
                        icon: `${req.protocol}://${req.get('host')}/images/default-notification-icon.png`,
                        url: `${req.protocol}://${req.get('host')}/codes/view/${newCode._id}`
                    }
                }).catch(err => { 
                    console.error(`Failed push to ${followerId}:`, err.message);
                });
            });
            await Promise.allSettled(notificationPromises);
        }
    } catch (notifError) {
        console.error('Error sending new post notifications:', notifError);
    }

    req.flash('success', 'Code/File uploaded successfully!');
    res.redirect(`/codes/view/${newCode._id}`);

  } catch (err) {
    // Cleanup files on error
    if (tempFileObject) tempFileObject.removeCallback();
    if (fileToCleanUp) {
        fs.unlink(fileToCleanUp).catch(e => console.error("Cleanup error:", e));
    }

    if (err.name === 'ValidationError') {
        let errors = Object.values(err.errors).map(val => val.message);
        req.flash('error', errors.join(', '));
        return res.redirect('/codes/upload');
    }
    
    console.error("Upload POST Error:", err);
    req.flash('error', `Upload failed: ${err.message || 'Unknown error'}`);
    
    const backURLReferer = req.header('Referer') || '/codes/upload';
    res.redirect(backURLReferer);
  }
});

router.get('/view/:id', async (req, res, next) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
        req.flash('error', 'Invalid Post ID.');
        return res.redirect('/');
    }
    const codeDocument = await Code.findById(req.params.id).populate('uploader', 'username avatar.url _id githubId githubAccessToken');
    if (!codeDocument) {
      req.flash('error', 'Code not found.');
      return res.redirect('/');
    }
    const code = codeDocument.toObject();

    if (!code.isPublic && (!req.session.user || !code.uploader._id.toString() === (req.session.user._id).toString() )) {
      req.flash('error', 'This code is private.');
      return res.redirect('/');
    }
    
    let fetchedSnippetContent = null;
    if (code.fileUrl && code.isSnippetTextFile) {
      try {
        const response = await axios.get(code.fileUrl, { timeout: 7000 });
        fetchedSnippetContent = response.data;
      } catch (fetchErr) {
        console.error(`Fetch snippet content error from ${code.fileUrl}:`, fetchErr.message);
      }
    }
    
    const comments = await Comment.find({ codePost: code._id })
        .populate('author.id', 'username avatar.url _id')
        .sort({ createdAt: -1 })
        .lean();

    if(typeof codeDocument.views !== 'number') codeDocument.views = 0;
    codeDocument.views += 1;
    await codeDocument.save();

    res.render('view', {
      code: { ...code, views: codeDocument.views, fetchedSnippetContent },
      comments,
      pageTitle: `${code.title} - ${res.locals.SITE_NAME}`
    });
  } catch (err) {
    next(err);
  }
});

router.get('/:id/edit', isLoggedIn, isAuthor, async (req, res, next) => {
    try {
        let codeToEdit = res.locals.code.toObject();
        let fetchedSnippetContentForEdit = null;

        if (codeToEdit.fileUrl && codeToEdit.isSnippetTextFile) {
            try {
                const response = await axios.get(codeToEdit.fileUrl, { timeout: 7000 });
                fetchedSnippetContentForEdit = response.data;
            } catch (fetchErr) {
                console.error(`Fetch snippet for edit error from ${codeToEdit.fileUrl}:`, fetchErr.message);
            }
        }
        res.render('edit', {
            code: { ...codeToEdit, fetchedSnippetContentForEdit },
            pageTitle: `Edit ${codeToEdit.title} - ${res.locals.SITE_NAME}`
        });
    } catch (err) {
        next(err);
    }
});

router.put('/:id', isLoggedIn, isAuthor, upload.single('file'), async (req, res, next) => {
  let tempFileObject = null;
  let fileToCleanUp = null;
  const codeToUpdate = res.locals.code;
  
  try {
    const { title, description, content: snippetContentFromForm, snippetLanguage, isPublic, removeFile } = req.body;

    if (!snippetContentFromForm && !req.file && !codeToUpdate.fileUrl && removeFile !== 'on') {
        req.flash('error', 'You must provide either code content or a file.');
        return res.redirect(`/codes/${req.params.id}/edit`);
    }
    
    // Gunakan fileUrl sebagai referensi penghapusan, atau cloudinaryPublicId jika ada (untuk backward compatibility)
    const oldFileUrl = codeToUpdate.fileUrl; 
    
    codeToUpdate.title = title;
    codeToUpdate.description = description;
    codeToUpdate.snippetLanguage = snippetLanguage;
    codeToUpdate.isPublic = isPublic === 'on';

    if (req.file) {
        // 1. User Upload File Baru
        if (oldFileUrl) {
            await deleteFromCatbox(oldFileUrl);
        }
        
        fileToCleanUp = req.file.path;
        const catboxUrl = await uploadToCatbox(req.file.path);
        
        codeToUpdate.fileUrl = catboxUrl;
        codeToUpdate.fileName = req.file.originalname;
        codeToUpdate.fileType = req.file.mimetype;
        codeToUpdate.cloudinaryPublicId = catboxUrl.split('/').pop();
        codeToUpdate.isSnippetTextFile = false;
        
        await fs.unlink(req.file.path);
        fileToCleanUp = null;

    } else if (removeFile === 'on') {
        // 2. User Menghapus File
        if (oldFileUrl) {
            await deleteFromCatbox(oldFileUrl);
        }
        codeToUpdate.fileUrl = null;
        codeToUpdate.fileName = null;
        codeToUpdate.fileType = null;
        codeToUpdate.cloudinaryPublicId = null;
        codeToUpdate.isSnippetTextFile = false;

    } else if (snippetContentFromForm) {
        // 3. User Update Text Snippet
        // Hapus file lama jika ada (terutama jika konten berubah, kita buat file baru di Catbox)
        if (oldFileUrl) {
            await deleteFromCatbox(oldFileUrl);
        }
        
        const sanitizedTitle = title.replace(/[^a-z0-9_.-]/gi, '_').substring(0,50) || 'snippet';
        const snippetFileExtension = getFileExtensionForSnippet(snippetLanguage);
        const snippetFileName = `${sanitizedTitle}${snippetFileExtension}`;

        tempFileObject = tmp.fileSync({ postfix: snippetFileExtension });
        await fs.writeFile(tempFileObject.name, snippetContentFromForm);
        
        const catboxUrl = await uploadToCatbox(tempFileObject.name);

        codeToUpdate.fileUrl = catboxUrl;
        codeToUpdate.fileName = snippetFileName;
        codeToUpdate.fileType = `text/${snippetLanguage === 'plaintext' ? 'plain' : snippetLanguage}`;
        codeToUpdate.cloudinaryPublicId = catboxUrl.split('/').pop();
        codeToUpdate.isSnippetTextFile = true;
        
        if (tempFileObject) tempFileObject.removeCallback();
    }

    await codeToUpdate.save();
    req.flash('success', 'Code/File updated successfully!');
    res.redirect(`/codes/view/${codeToUpdate._id}`);

  } catch (err) {
     if (tempFileObject) tempFileObject.removeCallback();
     if (fileToCleanUp) fs.unlink(fileToCleanUp).catch(e => {});

     if (err.name === 'ValidationError') {
        let errors = Object.values(err.errors).map(val => val.message);
        req.flash('error', errors.join(', '));
        return res.redirect(`/codes/${req.params.id}/edit`);
    }
    
    console.error("Code PUT Error:", err);
    req.flash('error', `Update failed: ${err.message || 'Unknown error'}`);
    
    const backURLReferer = req.header('Referer') || `/codes/${req.params.id}/edit`;
    res.redirect(backURLReferer);
  }
});

router.delete('/:id', isLoggedIn, isAuthor, async (req, res, next) => {
  try {
    const codeToDelete = res.locals.code;
    
    // Hapus file dari Catbox
    if (codeToDelete.fileUrl) {
        await deleteFromCatbox(codeToDelete.fileUrl);
    }
    
    await Comment.deleteMany({ codePost: codeToDelete._id });
    await Code.findByIdAndRemove(req.params.id);
    req.flash('success', 'Code/File and associated comments deleted successfully!');
    res.redirect('/');
  } catch (err) {
    next(err);
  }
});

router.get('/:id/download-snippet', async (req, res, next) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
        req.flash('error', 'Invalid Post ID.');
        return res.redirect(req.header('Referer') || '/');
    }
    const code = await Code.findById(req.params.id).lean();
    const backURL = req.header('Referer') || `/codes/view/${req.params.id}`;

    if (!code) {
      req.flash('error', 'Code not found.');
      return res.redirect(backURL);
    }
    if (!code.isPublic && (!req.session.user || !code.uploader.toString() === (req.session.user._id).toString())) {
      req.flash('error', 'This code is private.');
      return res.redirect('/');
    }

    if (code.fileUrl && code.isSnippetTextFile) {
      return res.redirect(code.fileUrl);
    } else {
      req.flash('error', 'This entry does not have a direct text snippet file to download.');
      return res.redirect(backURL);
    }
  } catch (err) {
    next(err);
  }
});

router.post('/:id/like', isLoggedIn, async (req, res, next) => {
    const backURL = req.header('Referer') || `/codes/view/${req.params.id}`;
    try {
        if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
            req.flash('error', 'Invalid Post ID.');
            return res.redirect(backURL);
        }
        const code = await Code.findById(req.params.id);
        if (!code) {
            req.flash('error', 'Code not found.');
            return res.redirect(backURL);
        }

        const userId = new mongoose.Types.ObjectId(req.session.user._id);
        const userIndexInLikes = code.likes.findIndex(id => id.equals(userId));
        let internalNotification;
        let pushNotificationPromise;

        if (userIndexInLikes > -1) {
            code.likes.splice(userIndexInLikes, 1);
            req.flash('success', 'Post unliked!');
        } else {
            code.likes.push(userId);
            if (!code.uploader.equals(userId)) {
                internalNotification = new Notification({
                    recipient: code.uploader,
                    sender: userId,
                    type: 'like',
                    targetPost: code._id,
                });
                pushNotificationPromise = notificationAPI_Server.send({
                    notificationId: 'post_liked',
                    user: { id: code.uploader.toString() },
                    mergeTags: {
                        likerName: req.session.user.username,
                        postTitle: code.title,
                        postId: code._id.toString(),
                        postUrl: `${req.protocol}://${req.get('host')}/codes/view/${code._id}`
                    },
                    webPush: { 
                        title: `${req.session.user.username} liked your post!`,
                        message: `Your post "${code.title}" received a new like.`,
                        icon: `${req.protocol}://${req.get('host')}/images/default-notification-icon.png`,
                        url: `${req.protocol}://${req.get('host')}/codes/view/${code._id}`
                    }
                }).catch(err => console.error(`Failed to send 'post_liked' NotificationAPI`, err.message));
            }
            req.flash('success', 'Post liked!');
        }
        await code.save();
        if (internalNotification) await internalNotification.save();
        if (pushNotificationPromise) await pushNotificationPromise;

        res.redirect(backURL);
    } catch (err) {
        console.error("Like Error:", err);
        req.flash('error', 'Could not update like status.');
        res.redirect(backURL);
    }
});

router.post('/:id/comments', isLoggedIn, async (req, res, next) => {
    const backURL = req.header('Referer') || `/codes/view/${req.params.id}`;
    try {
        if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
            req.flash('error', 'Invalid Post ID.');
            return res.redirect(backURL);
        }
        const code = await Code.findById(req.params.id);
        if (!code) {
            req.flash('error', 'Code not found.');
            return res.redirect(backURL);
        }
        if (!req.body.comment || !req.body.comment.text.trim()) {
            req.flash('error', 'Comment text cannot be empty.');
            return res.redirect(backURL);
        }

        const newComment = new Comment({
            text: req.body.comment.text,
            author: {
                id: req.session.user._id,
                username: req.session.user.username
            },
            codePost: code._id
        });
        await newComment.save();
        
        let internalNotification;
        let pushNotificationPromise;
        if (!code.uploader.equals(req.session.user._id)) {
            internalNotification = new Notification({
                recipient: code.uploader,
                sender: req.session.user._id,
                type: 'comment',
                targetPost: code._id,
            });
            pushNotificationPromise = notificationAPI_Server.send({
                notificationId: 'new_comment_on_post',
                user: { id: code.uploader.toString() },
                mergeTags: {
                    commenterName: req.session.user.username,
                    postTitle: code.title,
                    postId: code._id.toString(),
                    postUrl: `${req.protocol}://${req.get('host')}/codes/view/${code._id}#comment-${newComment._id}`
                },
                 webPush: { 
                    title: `New comment on "${code.title}"`,
                    message: `${req.session.user.username} commented: ${newComment.text.substring(0, 50)}...`,
                    icon: `${req.protocol}://${req.get('host')}/images/default-notification-icon.png`,
                    url: `${req.protocol}://${req.get('host')}/codes/view/${code._id}#comment-${newComment._id}`
                }
            }).catch(err => console.error(`Failed to send 'new_comment_on_post'`, err.message));
        }
        if (internalNotification) await internalNotification.save();
        if (pushNotificationPromise) await pushNotificationPromise;

        req.flash('success', 'Comment added successfully!');
        res.redirect(backURL + `#comment-${newComment._id}`);
    } catch (err) {
        if (err.name === 'ValidationError') {
            let errors = Object.values(err.errors).map(val => val.message);
            req.flash('error', errors.join(', '));
        } else {
            console.error("Comment POST Error:", err);
            req.flash('error', 'Could not add comment.');
        }
        res.redirect(backURL);
    }
});

router.delete('/:id/comments/:comment_id', isLoggedIn, async (req, res, next) => {
    const backURL = req.header('Referer') || `/codes/view/${req.params.id}`;
    try {
        if (!mongoose.Types.ObjectId.isValid(req.params.id) || !mongoose.Types.ObjectId.isValid(req.params.comment_id)) {
            req.flash('error', 'Invalid ID.');
            return res.redirect(backURL);
        }
        const comment = await Comment.findById(req.params.comment_id);
        if (!comment) {
            req.flash('error', 'Comment not found.');
            return res.redirect(backURL);
        }
        if (!comment.author.id.equals(req.session.user._id)) {
            req.flash('error', 'You are not authorized to delete this comment.');
            return res.redirect(backURL);
        }
        await Comment.findByIdAndRemove(req.params.comment_id);
        req.flash('success', 'Comment deleted successfully!');
        res.redirect(backURL + '#comments-section');
    } catch (err) {
        console.error("Comment DELETE Error:", err);
        req.flash('error', 'Could not delete comment.');
        res.redirect(backURL);
    }
});

router.post('/:id/export-gist', isLoggedIn, async (req, res, next) => {
    const backURL = req.header('Referer') || `/codes/view/${req.params.id}`;
    try {
        if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
            req.flash('error', 'Invalid Post ID.');
            return res.redirect(backURL);
        }
        const code = await Code.findById(req.params.id).lean();
        const user = await User.findById(req.session.user._id).select('githubAccessToken').lean();

        if (!code) {
            req.flash('error', 'Code not found.');
            return res.redirect(backURL);
        }
        if (!user || !user.githubAccessToken) {
            req.flash('error', 'GitHub not linked or access token missing. Please link your GitHub account in your profile settings.');
            return res.redirect(`/${req.session.user.username.toLowerCase()}`);
        }

        let contentToExport = '';
        let fileNameForGist = `${code.title.replace(/[^a-zA-Z0-9_.-]/g, '_').substring(0,50) || 'snippet'}${getFileExtensionForSnippet(code.snippetLanguage)}`;

        if (code.isSnippetTextFile && code.fileUrl) {
            // Ambil konten dari Catbox URL
            const response = await axios.get(code.fileUrl, { timeout: 7000 });
            contentToExport = response.data;
        } else if (!code.isSnippetTextFile && code.fileName) {
            contentToExport = `File: ${code.fileName}\nDescription: ${code.description || ''}\n\nView original on ${res.locals.SITE_NAME}: ${req.protocol}://${req.get('host')}/codes/view/${code._id}`;
            fileNameForGist = `${code.fileName}.md`;
        } else if (code.isSnippetTextFile && !code.fileUrl) {
            req.flash('error', 'Snippet content seems to be missing (no fileUrl). Cannot export.');
            return res.redirect(backURL);
        }
         else {
             req.flash('error', 'No content available to export to Gist.');
             return res.redirect(backURL);
        }

        const gistPayload = {
            description: code.title,
            public: code.isPublic,
            files: {
                [fileNameForGist]: {
                    content: contentToExport
                }
            }
        };
        
        const gistResponse = await axios.post('https://api.github.com/gists', gistPayload, {
            headers: { 'Authorization': `token ${user.githubAccessToken}`, 'Accept': 'application/vnd.github.v3+json' }
        });
        
        const gistUrl = gistResponse.data.html_url;

        req.flash('success', `Successfully exported to GitHub Gist! View it here: <a href="${gistUrl}" target="_blank" class="font-bold hover:underline">${gistUrl}</a>`);
        res.redirect(backURL);

    } catch (err) {
        console.error("Gist Export Error:", err.response ? err.response.data : err.message);
        let errMsg = `Failed to export to Gist.`;
        if (err.isAxiosError && err.response && err.response.data && err.response.data.message) {
            errMsg = `GitHub API Error: ${err.response.data.message}`;
        } else if (err.isAxiosError) {
            errMsg = `Network error during Gist export: ${err.message}`;
        }
        req.flash('error', errMsg);
        res.redirect(backURL);
    }
});

router.post('/:id/execute-judge0', isLoggedIn, async (req, res, next) => {
    const { codeContent, language, stdin } = req.body;

    if (!codeContent || !language) {
        return res.status(400).json({ success: false, error: 'Code content and language are required.' });
    }

    const languageId = getJudge0LanguageId(language);
    if (!languageId) {
        return res.status(400).json({ success: false, error: `Language "${language}" is not supported for server-side execution via Judge0.` });
    }

    if (!process.env.JUDGE0_RAPIDAPI_KEY || !process.env.JUDGE0_RAPIDAPI_HOST) {
        console.error("Server Config Error: Judge0 API Key or Host not configured in .env");
        return res.status(500).json({ success: false, error: 'Server-side execution service is not configured by the administrator.' });
    }

    try {
        const options = {
            method: 'POST',
            url: `https://${process.env.JUDGE0_RAPIDAPI_HOST}/submissions`,
            params: {
                base64_encoded: 'false',
                wait: 'true'
            },
            headers: {
                'Content-Type': 'application/json',
                'X-RapidAPI-Key': process.env.JUDGE0_RAPIDAPI_KEY,
                'X-RapidAPI-Host': process.env.JUDGE0_RAPIDAPI_HOST
            },
            data: {
                language_id: languageId,
                source_code: codeContent,
                stdin: stdin || ''
            }
        };

        const judgeResponse = await axios.request(options);
        
        if (judgeResponse && judgeResponse.data) {
            return res.json({
                success: true,
                output: judgeResponse.data.stdout,
                stderr: judgeResponse.data.stderr,
                status: judgeResponse.data.status ? judgeResponse.data.status.description : 'Unknown Status',
                time: judgeResponse.data.time,
                memory: judgeResponse.data.memory,
                compile_output: judgeResponse.data.compile_output,
                message: judgeResponse.data.message
            });
        } else {
            return res.status(500).json({ success: false, error: 'Received an invalid response from the execution service.' });
        }

    } catch (error) {
        console.error('Judge0 API Execution Error on Server:', error.message);
        let statusCode = 500;
        let responseData = { success: false, error: 'Failed to execute code via Judge0 API.' };

        if (error.isAxiosError && error.response) {
            statusCode = error.response.status || 500;
            responseData.details = error.response.data;
        } else {
            responseData.error = `Internal server error during execution: ${error.message}`;
        }
        return res.status(statusCode).json(responseData);
    }
});

module.exports = router;